import datetime
import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from stats_due import due  # noqa: E402

UTC = datetime.timezone.utc


def vn(day, hour, minute=20):
    """A UTC instant given as a Vietnam (UTC+7) wall-clock time on December 2026."""
    return datetime.datetime(2026, 12, day, hour, minute, tzinfo=datetime.timezone(datetime.timedelta(hours=7))).astimezone(UTC)


class Due(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = os.path.join(self.tmp.name, "stats.json")

    def built(self, to):
        with open(self.path, "w", encoding="utf-8") as f:
            json.dump({"from": "2026-11-21T00:00:00+07:00", "to": to, "n": 1, "s": {}}, f)

    def test_missing_file_is_due(self):
        self.assertTrue(due(self.path, vn(21, 12)))

    def test_unreadable_file_is_due(self):
        with open(self.path, "w", encoding="utf-8") as f:
            f.write("{")
        self.assertTrue(due(self.path, vn(21, 12)))

    def test_force_is_due(self):
        self.built("2026-12-21T03:00:00+07:00")
        self.assertTrue(due(self.path, vn(21, 3, 50), force=True))

    def test_first_run_from_3am_is_due(self):
        self.built("2026-12-20T03:00:00+07:00")
        self.assertTrue(due(self.path, vn(21, 3, 20)))

    def test_second_run_same_hour_is_not_due(self):
        self.built("2026-12-21T03:00:00+07:00")
        self.assertFalse(due(self.path, vn(21, 3, 50)))

    def test_rebuilt_before_the_3am_snapshot_landed_is_not_due_again(self):
        self.built("2026-12-21T02:00:00+07:00")
        self.assertFalse(due(self.path, vn(21, 3, 50)))

    def test_before_3am_is_not_due(self):
        self.built("2026-12-20T03:00:00+07:00")
        self.assertFalse(due(self.path, vn(21, 2, 50)))

    def test_missed_3am_hour_catches_up_later_that_day(self):
        self.built("2026-12-20T03:00:00+07:00")
        self.assertTrue(due(self.path, vn(21, 9)))

    def test_vietnam_date_not_utc_date(self):
        # 22/12 00:20 UTC is 07:20 in Vietnam: stats built for 22/12 Vietnam time are current
        self.built("2026-12-22T03:00:00+07:00")
        self.assertFalse(due(self.path, datetime.datetime(2026, 12, 22, 0, 20, tzinfo=UTC)))


if __name__ == "__main__":
    unittest.main()
