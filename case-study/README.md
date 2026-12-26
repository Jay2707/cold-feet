# Case study: a streaming service

A hand-built model on real KKBox data, made before the Cold Feet engine. It shows what a specialist finds that an automatic tool does not, such as the broken billing day below. It uses XGBoost, trained on 1.9 million rows and tested on a later month.

**Contact the riskiest 10% of subscribers and you reach 67% of everyone who is about to leave.** That is 6.7 times what random contact would reach.

## Results

Test month: February 2017, 871,990 subscribers, 3.6% churn. The model trained on June to November 2016.

| Model | AUC | Average precision | AUC on KKBox's own March labels |
|---|---|---|---|
| Profile only, logistic regression | 0.755 | 0.097 | 0.757 |
| Profile and plan, logistic regression | 0.779 | 0.136 | 0.785 |
| One rule: auto-renew is off | 0.793 | 0.154 | 0.796 |
| All 32 features, logistic regression | 0.837 | 0.282 | 0.827 |
| **All 32 features, XGBoost** | **0.855** ± 0.003 | **0.303** | **0.833** |

Weak spots:

- Among subscribers with auto-renew on, AUC is only 0.66. They rarely leave (1.3%) and give little warning, but they are 32% of all leavers.
- It underestimates churn in the safest groups (0.1% predicted against 0.4% actual in the safest tenth). The riskiest groups are well calibrated.
- It ranks who is likely to leave. It does not know who an offer would persuade.

## Decisions worth knowing about

**The test copies real use.** Features use only payments made before the 1st of the month. January is skipped because its outcomes were not final on 1 February. A test in `test_features.py` adds future payments and checks that no feature changes.

**A billing outage looked like churn.** On 5 December 2016, payment method 41 logged 4,251 payments instead of about 19,000. As a result, 81% of its subscribers due that day looked like churners. 98% of those paid again, typically one billing cycle later. Those 19,185 rows are dropped, because the true outcome is unknown. Leaving them in cuts validation AUC from 0.90 to 0.63.

**History has a fixed length.** The data starts in January 2015, so lifetime totals would grow every month and drift away from what the model learned. All payment-history features look back 450 days.

**Easy wins are excluded.** People who had already cancelled and trial users who never paid are easy to predict and would inflate the score.

**A second implementation agrees.** `tests/engine.test.js` loads these trees into the Cold Feet engine and checks scores and TreeSHAP reasons against XGBoost on 200 subscribers.

## Run it

Needs a 1.5 GB download and about 3 minutes on 4 cores. From the project folder:

```bash
pip install -r requirements.txt
```

```bash
./case-study/download.sh && python case-study/features.py && python case-study/train.py
```

The raw KKBox rows belong to a Kaggle competition and are not included.
