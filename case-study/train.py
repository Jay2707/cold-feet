"""Train on June-November 2016, stop early on December, score February 2017 once.

Writes model.json (the trees) and results.json
(every number in this folder's README).
"""
import json

import duckdb
import numpy as np
import pandas as pd
import xgboost as xgb
from sklearn.impute import SimpleImputer
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import average_precision_score, roc_auc_score
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler

from features import BUILT, CATEGORICAL, GAP_DAY, GAP_METHOD, NUMERIC, OFFICIAL, RAW, ROOT, TEST, TRAIN, VALID

OUT = ROOT / "case-study"
FEATURES = NUMERIC + [f"{c}_rate" for c in CATEGORICAL]
PROFILE = ["age", "gender_known", "city_rate", "channel_rate", "account_age_days"]
PLAN = [*PROFILE, "plan_days", "list_price", "paid"]
PARAMS = dict(objective="binary:logistic", eval_metric="auc", max_depth=5, eta=0.12,
              min_child_weight=20, subsample=0.8, colsample_bytree=0.7, seed=0)


def load(name):
    return pd.read_parquet(BUILT / f"{name}.parquet")


def churn_rates(train, column, prior=50):
    """Smoothed churn rate per category, so rare ones fall back to the average."""
    seen = train.groupby(column).churn.agg(["sum", "count"])
    return (seen["sum"] + prior * train.churn.mean()) / (seen["count"] + prior)


def matrix(df):
    return xgb.DMatrix(df[FEATURES].astype("float32"), df.churn)


def export_model(model, rates, base_rate):
    """Flatten the trees into plain arrays that web/engine/boost.js can walk."""
    learner = json.loads(model.save_raw("json"))["learner"]
    trees = [[t["split_indices"], t["split_conditions"], t["left_children"], t["right_children"],
              t["default_left"], t["sum_hessian"]] for t in learner["gradient_booster"]["model"]["trees"]]
    margin = float(model.predict(xgb.DMatrix(np.full((1, len(FEATURES)), np.nan), feature_names=FEATURES),
                                 output_margin=True)[0])
    return {"features": FEATURES, "trees": trees, "missing_margin": margin, "base_rate": base_rate,
            "rates": {c: {str(int(k)): round(v, 6) for k, v in r.items()} for c, r in rates.items()}}


def auc_error(auc, pos, neg):
    """Hanley-McNeil 95% half-width for an AUC."""
    q1, q2 = auc / (2 - auc), 2 * auc**2 / (1 + auc)
    return 1.96 * np.sqrt((auc * (1 - auc) + (pos - 1) * (q1 - auc**2) + (neg - 1) * (q2 - auc**2)) / (pos * neg))


def main():
    train = pd.concat([load(s).sample(frac=0.4, random_state=0) for s in TRAIN])
    valid, test, official, with_gap = load(VALID), load(TEST), load(OFFICIAL), load("with_gap")
    base_rate = train.churn.mean()
    rates = {c: churn_rates(train, c) for c in CATEGORICAL}
    for df in (train, valid, test, official, with_gap):
        for c, r in rates.items():
            df[f"{c}_rate"] = df[c].map(r).fillna(base_rate)

    model = xgb.train(PARAMS, matrix(train), 400, evals=[(matrix(valid), "valid")],
                      early_stopping_rounds=20, verbose_eval=False)
    model = model[: model.best_iteration + 1]
    scores = {"test": model.predict(matrix(test)), "official": model.predict(matrix(official))}

    def logistic(cols):
        fit = make_pipeline(SimpleImputer(strategy="median"), StandardScaler(), LogisticRegression(max_iter=300))
        fit.fit(train[cols], train.churn)
        return lambda df: fit.predict_proba(df[cols])[:, 1]

    contenders = [
        ("Profile only, logistic regression", logistic(PROFILE)),
        ("Profile and plan, logistic regression", logistic(PLAN)),
        ("One rule: auto-renew is off", lambda df: 1 - df.auto_renew),
        ("All 32 features, logistic regression", logistic(FEATURES)),
        ("All 32 features, XGBoost", lambda df: model.predict(matrix(df))),
    ]
    ladder = []
    for name, predict in contenders:
        p = predict(test)
        ladder.append({"name": name, "auc": roc_auc_score(test.churn, p), "ap": average_precision_score(test.churn, p),
                       "official": roc_auc_score(official.churn, predict(official))})
        print(f"{name:40s} AUC {ladder[-1]['auc']:.4f}  AP {ladder[-1]['ap']:.4f}  KKBox labels {ladder[-1]['official']:.4f}")

    p, y = scores["test"], test.churn.to_numpy()
    order = np.argsort(-p, kind="stable")
    caught = np.cumsum(y[order])
    monthly_price = (test.paid / test.plan_days.clip(lower=1) * 30).to_numpy()
    caught_value = np.cumsum((y * monthly_price)[order])
    cuts = [round(len(y) * k / 100) for k in range(1, 101)]
    bins = np.array_split(order[::-1], 10)

    def segment(name, mask):
        return {"name": name, "n": int(mask.sum()), "churn": float(y[mask].mean()),
                "share": float(y[mask].sum() / y.sum()), "auc": roc_auc_score(y[mask], p[mask])}

    auto, fresh = test.auto_renew.to_numpy() == 1, ~test.msno.isin(train.msno).to_numpy()
    sample = test.sample(20_000, random_state=0)
    shap = np.abs(model.predict(matrix(sample), pred_contribs=True)[:, :-1]).mean(0)

    volume = duckdb.sql(f"""select transaction_date::varchar d, count(*) n from '{RAW}/transactions.parquet'
        where payment_method_id = {GAP_METHOD} and transaction_date between '20161201' and '20161210'
        group by 1 order by 1""").fetchall()
    gap = with_gap[with_gap.method == GAP_METHOD].groupby(with_gap.expires.astype("datetime64[ns]").dt.day).churn.agg(["mean", "size"])

    # Of the subscribers that day's missing data would have called churned, how many paid again?
    hit = with_gap[(with_gap.method == GAP_METHOD) & (with_gap.expires.astype(str).str[:10] == GAP_DAY) & (with_gap.churn == 1)][["msno"]]
    lost, returned, wait = duckdb.sql(f"""select count(*), count(d), median(d - date '{GAP_DAY}') from (
        select msno, min(strptime(transaction_date, '%Y%m%d')::date) filter (is_cancel = 0) d from hit
        left join (select * from '{RAW}/transactions.parquet' where transaction_date > '20161205') using (msno) group by 1)""").fetchall()[0]

    results = {
        "rows": {"transactions": duckdb.sql(f"select count(*) from '{RAW}/transactions.parquet'").fetchall()[0][0],
                 "train": len(train), "train_people": int(train.msno.nunique()), "valid": len(valid),
                 "test": len(test), "official": len(official), "churners": int(y.sum())},
        "trees": len(model.get_dump()), "valid_auc": roc_auc_score(valid.churn, model.predict(matrix(valid))),
        "auc_error": auc_error(ladder[-1]["auc"], y.sum(), len(y) - y.sum()), "ladder": ladder,
        "gains": [{"contacted": c, "caught": int(caught[c - 1]), "value": float(caught_value[c - 1])} for c in cuts],
        "calibration": [{"predicted": float(p[b].mean()), "observed": float(y[b].mean())} for b in bins],
        "segments": [segment("Auto-renew on", auto), segment("Auto-renew off", ~auto),
                     segment("Never seen in training", fresh)],
        "importance": sorted(({"feature": f, "value": float(v)} for f, v in zip(FEATURES, shap)), key=lambda r: -r["value"])[:10],
        "gap": {"day": GAP_DAY, "volume": volume, "churn_by_expiry_day": gap["mean"].round(5).tolist(),
                "rows": len(with_gap) - len(valid), "lost": lost, "returned": returned,
                "median_wait": float(wait), "auc_with_gap": roc_auc_score(with_gap.churn, model.predict(matrix(with_gap)))},
    }
    print(json.dumps({k: v for k, v in results.items() if k != "gains"}, indent=1, default=float))
    for k in (1, 5, 10, 20, 30):
        g = results["gains"][k - 1]
        print(f"top {k}%: {g['caught'] / y.sum():.1%} of churners, precision {g['caught'] / g['contacted']:.1%}")

    (OUT / "results.json").write_text(json.dumps(results, default=float))
    (OUT / "model.json").write_text(json.dumps(export_model(model, rates, base_rate), separators=(",", ":")))
    # Made-up customers: each column is drawn on its own, so no row belongs to a real person.
    check = pd.DataFrame({f: test[f].sample(200, random_state=i).array for i, f in enumerate(FEATURES)}).assign(churn=0)
    parity = {"x": json.loads(check[FEATURES].astype("float32").to_json(orient="values", double_precision=10)),
              "p": model.predict(matrix(check)).tolist(), "shap": model.predict(matrix(check), pred_contribs=True).tolist()}
    (OUT / "parity.json").write_text(json.dumps(parity))
    model.save_model(BUILT / "model.ubj")


if __name__ == "__main__":
    main()
