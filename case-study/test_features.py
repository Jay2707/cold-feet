"""The label rule and the no-peeking rule, on a handful of made-up subscribers."""
import sys
from pathlib import Path

import duckdb
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from features import cohort, prepare

SNAP = "2017-02-01"


def build(payments, snap=SNAP):
    """payments: (who, paid on, expires, is_cancel), all method 38 unless a fifth value is given."""
    con = duckdb.connect()
    con.sql("""create table pay (msno varchar, payment_method_id int, payment_plan_days int, plan_list_price int,
        actual_amount_paid int, is_auto_renew int, is_cancel int, transaction_date varchar, membership_expire_date varchar)""")
    for who, on, expires, cancel, *method in payments:
        con.execute("insert into pay values (?, ?, 30, 149, 149, 1, ?, ?, ?)", [who, *(method or [38]), cancel, on, expires])
    con.sql("""create table people as select distinct msno, 1 city, 30 bd, 'male' gender, 7 registered_via,
        '20150101' registration_init_time from pay""")
    prepare(con, "pay")
    return cohort(con, snap, "people").df().set_index("msno")


@pytest.mark.parametrize("next_payment, churned", [
    (("a", "20170210", "20170310", 0), 0),  # renewed on the day
    (("a", "20170312", "20170411", 0), 0),  # 30 days late still counts as staying
    (("a", "20170313", "20170412", 0), 1),  # 31 days late does not
    (("a", "20170209", "20170210", 1), 1),  # cancelled and never came back
])
def test_label_follows_the_30_day_rule(next_payment, churned):
    assert build([("a", "20170110", "20170210", 0), next_payment]).loc["a", "churn"] == churned


def test_features_cannot_see_past_the_snapshot():
    past = [("a", "20161210", "20170110", 0), ("a", "20170110", "20170210", 0)]
    before = build(past).drop(columns="churn")
    after = build([*past, ("a", "20170201", "20170303", 0), ("a", "20170205", "20170210", 1)]).drop(columns="churn")
    assert before.equals(after)


def test_who_is_in_the_cohort():
    who = build([
        ("due", "20170110", "20170210", 0),
        ("later", "20170131", "20170302", 0),
        ("cancelled", "20170110", "20170210", 0), ("cancelled", "20170115", "20170210", 1),
    ])
    assert list(who.index) == ["due"]


def test_missing_billing_day_is_dropped_not_called_churn():
    payments = [("hit", "20161105", "20161205", 0, 41), ("hit", "20170105", "20170205", 0, 41),
                ("other", "20161105", "20161205", 0, 38)]
    assert list(build(payments, "2016-12-01").index) == ["other"]
    assert build(payments).loc["hit", "n_lapses"] == 0
