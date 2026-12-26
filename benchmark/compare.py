"""Cold Feet against XGBoost on the same rows: python benchmark/compare.py file.csv Target Leaving [splits]

Each split hides 20% of the file from both. XGBoost gets every column except IDs and the
columns Cold Feet found to give the answer away, one-hot encoded, with early stopping.
"""
import json
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
import pandas as pd
import xgboost as xgb
from sklearn.metrics import roc_auc_score
from sklearn.model_selection import train_test_split

CLI = Path(__file__).parent.parent / "cli.js"


def split(path, target, leaving, seed, folder):
    df = pd.read_csv(path)
    y = (df[target].astype(str) == leaving).astype(int)
    train, test = train_test_split(df, test_size=0.2, random_state=seed, stratify=y)
    names = [Path(folder) / f"{part}{seed}.csv" for part in ("train", "test", "scored")]
    train.to_csv(names[0], index=False)
    test.drop(columns=target).to_csv(names[1], index=False)
    done = subprocess.run(["node", CLI, names[0], "--target", target, "--leaving", leaving, "--score", names[1], "--out", names[2]],
                          capture_output=True, text=True, check=True).stdout
    ours = roc_auc_score(y[test.index], pd.read_csv(names[2]).churn_risk)

    removed = [line.split("removed ")[1].split(":")[0] for line in done.splitlines() if "removed " in line and "shuffled" not in line]
    x = df.drop(columns=[target, *removed])
    x = x.drop(columns=[c for c in x if x[c].dtype == object and x[c].nunique() > len(x) / 2 or c.lower().replace(" ", "") in ("customerid",)])
    x = pd.get_dummies(x).astype("float32")
    x.columns = [str(i) for i in range(x.shape[1])]
    fit, stop = train_test_split(train.index, test_size=0.2, random_state=seed, stratify=y[train.index])
    model = xgb.XGBClassifier(n_estimators=600, learning_rate=0.05, max_depth=4, subsample=0.8, colsample_bytree=0.7, early_stopping_rounds=30, n_jobs=1, eval_metric="logloss")
    model.fit(x.loc[fit], y[fit], eval_set=[(x.loc[stop], y[stop])], verbose=False)
    return ours, roc_auc_score(y[test.index], model.predict_proba(x.loc[test.index])[:, 1])


if __name__ == "__main__":
    path, target, leaving, *rest = sys.argv[1:]
    with tempfile.TemporaryDirectory() as folder, ThreadPoolExecutor(2) as pool:
        scores = np.array(list(pool.map(lambda s: split(path, target, leaving, s, folder), range(int(rest[0]) if rest else 5))))
    ours, theirs = scores.mean(0)
    print(json.dumps({"file": Path(path).name, "splits": len(scores), "cold_feet": round(ours, 4), "xgboost": round(theirs, 4), "difference_sd": round(float((scores[:, 0] - scores[:, 1]).std()), 4)}))
