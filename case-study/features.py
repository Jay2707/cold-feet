"""Point-in-time features and churn labels for monthly expiry cohorts.

A cohort is every paying subscriber whose membership is due to expire in month M
and who has not already cancelled. We stand on the 1st of M (the snapshot) and may
only read transactions made before it. Churn uses KKBox's own rule: no new paid-for membership within 30 days
of the expiry date.
"""
import sys
import time
from pathlib import Path

import duckdb

ROOT = Path(__file__).resolve().parents[1]
RAW, BUILT = ROOT / "data/raw", ROOT / "data/built"

# Label for month M is only final 30 days after its last expiry, so the model tested on
# February could not have seen January's outcomes. January is skipped, not used.
TRAIN = ["2016-06-01", "2016-07-01", "2016-08-01", "2016-09-01", "2016-10-01", "2016-11-01"]
VALID = "2016-12-01"
TEST = "2017-02-01"
OFFICIAL = "2017-03-01"  # labelled by KKBox itself (train_v2), never by our rule

# A fixed window, so a feature means the same thing in June as it does in February.
# Must stay longer than the longest plan (410 days).
LOOKBACK_DAYS = 450

# On 5 Dec 2016 method 41 logged 4,251 payments instead of ~18,700, and 98% of the
# "churners" it produced paid again a month later. Billing data is missing, so the outcome of
# anyone expiring that day is unknown: they are dropped, not labelled as churn.
GAP_METHOD, GAP_DAY = 41, "2016-12-05"

NUMERIC = [
    "auto_renew", "plan_days", "list_price", "paid", "discount", "price_per_day",
    "days_to_expiry", "days_since_tx", "n_tx", "tenure_days", "account_age_days",
    "total_paid", "n_cancels", "days_since_cancel", "n_lapses", "n_churns",
    "longest_gap", "last_gap", "last_lead", "avg_lead", "n_plan_changes", "n_methods",
    "auto_renew_share", "prev_auto_renew", "free_share", "tx_90d", "price_change", "age", "gender_known",
]
CATEGORICAL = ["method", "channel", "city"]  # turned into churn rates learnt on TRAIN only

PREPARE = """
create or replace table tx as
with raw as (
  select distinct msno, payment_method_id method, payment_plan_days plan_days,
         plan_list_price list_price, actual_amount_paid paid, is_auto_renew auto_renew, is_cancel,
         strptime(transaction_date, '%Y%m%d')::date d,
         strptime(membership_expire_date, '%Y%m%d')::date expires
  from {transactions}
), seq as (
  select *, row_number() over w i, lag(expires) over w prev_expires,
         lag(paid) over w prev_paid, lag(plan_days) over w prev_plan,
         lag(auto_renew) over w prev_auto_renew
  from raw window w as (partition by msno order by d, is_cancel, expires, method, paid)
)
select *, case when is_cancel = 0 and not (method = {gap_method} and prev_expires = date '{gap_day}')
            then greatest(d - prev_expires, 0) end gap,
       case when is_cancel = 0 then least(greatest(prev_expires - d, 0), 60) end lead_days
from seq
"""

COHORT = """
with past as (select * from tx where d < date '{snap}' and d >= date '{snap}' - {lookback}),
now as (
  select msno, max(i) i, count(*) n_tx, date '{snap}' - min(d) tenure_days, sum(paid) total_paid,
         sum(is_cancel) n_cancels, date '{snap}' - max(d) filter (is_cancel = 1) days_since_cancel,
         count(*) filter (gap between 1 and 3650) n_lapses, count(*) filter (gap between 31 and 3650) n_churns,
         max(gap) filter (gap <= 3650) longest_gap, avg(lead_days) avg_lead,
         count(*) filter (plan_days <> prev_plan) n_plan_changes, count(distinct method) n_methods,
         avg(auto_renew) auto_renew_share, avg((paid = 0)::int) free_share,
         count(*) filter (d >= date '{snap}' - 90) tx_90d
  from past group by msno
),
due as (
  select n.*, p.expires, p.method, p.auto_renew, p.plan_days, p.list_price, p.paid,
         (p.list_price - p.paid) / nullif(p.list_price, 0) discount,
         p.paid / nullif(p.plan_days, 0) price_per_day,
         p.expires - date '{snap}' days_to_expiry, date '{snap}' - p.d days_since_tx,
         p.gap last_gap, p.lead_days last_lead, p.prev_auto_renew,
         p.paid - p.prev_paid price_change
  from now n join past p using (msno, i)
  where p.expires >= date '{snap}' and p.expires < date '{snap}' + interval 1 month
    and p.is_cancel = 0 and n.total_paid > 0
    and ({keep_gap} or not (p.method = {gap_method} and p.expires = date '{gap_day}'))
),
renewed as (
  select distinct due.msno from due join tx on tx.msno = due.msno
  where tx.d >= date '{snap}' and tx.d <= due.expires + 30 and tx.is_cancel = 0 and tx.expires > due.expires
)
select due.* exclude (i), date '{snap}' as snapshot, {label} as churn,
       date '{snap}' - strptime(m.registration_init_time, '%Y%m%d')::date account_age_days,
       case when m.bd between 10 and 80 then m.bd end age, (m.gender in ('male', 'female'))::int gender_known,
       m.registered_via channel, m.city
from due left join {members} m using (msno) {join}
"""


def prepare(con, transactions):
    """Order each subscriber's payments and measure the gap before each one."""
    con.sql(PREPARE.format(transactions=transactions, gap_method=GAP_METHOD, gap_day=GAP_DAY))


def cohort(con, snap, members, official=None, keep_gap=False):
    """Features and label for one snapshot. `official` swaps in KKBox's labels."""
    if official:
        label, join = "o.is_churn", f"join {official} o using (msno)"
    else:
        label, join = "(due.msno not in (select msno from renewed))::int", ""
    return con.sql(COHORT.format(snap=snap, members=members, label=label, join=join, lookback=LOOKBACK_DAYS,
                                 gap_method=GAP_METHOD, gap_day=GAP_DAY, keep_gap=keep_gap))


def main():
    con = duckdb.connect(str(BUILT / "work.duckdb"))
    prepare(con, f"'{RAW}/transactions.parquet'")
    for snap in [*TRAIN, VALID, TEST, OFFICIAL]:
        t = time.time()
        official = f"'{RAW}/targets.parquet'" if snap == OFFICIAL else None
        cohort(con, snap, f"'{RAW}/members.parquet'", official).write_parquet(f"{BUILT}/{snap}.parquet")
        if snap == VALID:  # kept only to show what the missing billing day would have done
            cohort(con, snap, f"'{RAW}/members.parquet'", keep_gap=True).write_parquet(f"{BUILT}/with_gap.parquet")
        n, rate = con.sql(f"select count(*), avg(churn) from '{BUILT}/{snap}.parquet'").fetchall()[0]
        print(f"{snap}  {n:>9,} subscribers  churn {rate:.2%}  {time.time() - t:.0f}s", file=sys.stderr)


if __name__ == "__main__":
    main()
