import gzip
import io
import json
import os
import sys
import tempfile
import unittest
import urllib.error
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import collect  # noqa: E402

LM = "Mon, 21 Dec 2026 03:00:00 GMT"


def rows(n=1100, name="A", status="ACTIVE"):
    return [
        {"category_slug": "car_charging_station", "entity_id": f"s{i}", "name": f"{name}{i}", "address": "x",
         "lat": 10.0, "lng": 106.0, "charging_status": status}
        for i in range(n)
    ]


def lm(h):
    return f"Mon, 21 Dec 2026 {h:02d}:00:00 GMT"


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = self.tmp.name
        os.makedirs(os.path.join(self.root, "data"))
        self.addCleanup(self.tmp.cleanup)

    def data(self, name):
        with open(os.path.join(self.root, "data", name), encoding="utf-8") as f:
            return json.load(f)

    def run_main(self, latest, feed):
        """feed: gen -> (rows, lm) or an exception to raise."""
        def fake_fetch(url):
            gen = int(url.rsplit("-", 1)[1].split(".")[0])
            v = feed[gen]
            if isinstance(v, Exception):
                raise v
            return json.dumps({"data": v[0]}).encode(), v[1]
        with mock.patch.object(collect, "fetch", fake_fetch), \
                mock.patch.object(collect, "latest_generation", lambda: latest):
            return collect.main(self.root)


class StationsGen(Base):
    def test_gap_fill_does_not_overwrite_newer_details(self):
        collect.snapshot(self.root, 20, rows(name="New"), lm(5))
        collect.snapshot(self.root, 19, rows(name="Old"), lm(4))
        self.assertEqual(self.data("stations.json")["s0"][0], "New0")
        self.assertEqual(self.data("stations.gen.json"), {"gen": 20})

    def test_older_gen_still_adds_unknown_station(self):
        collect.snapshot(self.root, 20, rows(1100), lm(5))
        collect.snapshot(self.root, 19, rows(1101), lm(4))
        self.assertIn("s1100", self.data("stations.json"))
        self.assertEqual(len(self.data("index.json")), 1101)

    def test_in_order_updates_details(self):
        collect.snapshot(self.root, 19, rows(name="Old"), lm(4))
        collect.snapshot(self.root, 20, rows(name="New"), lm(5))
        self.assertEqual(self.data("stations.json")["s0"][0], "New0")
        self.assertEqual(self.data("stations.gen.json"), {"gen": 20})


class Gaps(Base):
    def setUp(self):
        super().setUp()
        # the feeds below are laid out for a 3-generation lookback
        p = mock.patch.object(collect, "LOOKBACK", 3)
        p.start()
        self.addCleanup(p.stop)

    def test_failure_recorded_and_cleared_on_later_success(self):
        feed = {17: (rows(), lm(1)), 18: ValueError("bad json"), 19: (rows(), lm(3)), 20: (rows(), lm(4))}
        _, lost = self.run_main(20, feed)
        self.assertEqual(lost, [])
        g = self.data("gaps.json")
        self.assertEqual(g["18"]["reason"], "ValueError: bad json")
        self.assertFalse(g["18"]["final"])
        feed[18] = (rows(), lm(2))
        self.run_main(21, {**feed, 21: (rows(), lm(5))})
        self.assertNotIn("18", self.data("gaps.json"))

    def test_final_non_404_failure_reports_lost(self):
        feed = {17: TimeoutError("slow"), 18: (rows(), lm(2)), 19: (rows(), lm(3)), 20: (rows(), lm(4))}
        _, lost = self.run_main(20, feed)
        self.assertEqual(lost, [17])
        self.assertTrue(self.data("gaps.json")["17"]["final"])

    def test_second_run_same_latest_does_not_report_again(self):
        feed = {17: TimeoutError("slow"), 18: (rows(), lm(2)), 19: (rows(), lm(3)), 20: (rows(), lm(4))}
        self.run_main(20, feed)
        with open(os.path.join(self.root, "data", "gaps.json"), "rb") as f:
            before = f.read()
        _, lost = self.run_main(20, feed)
        self.assertEqual(lost, [])
        with open(os.path.join(self.root, "data", "gaps.json"), "rb") as f:
            self.assertEqual(f.read(), before)

    def test_final_404_is_recorded_but_not_fatal(self):
        err = urllib.error.HTTPError("u", 404, "nf", {}, io.BytesIO())
        feed = {17: err, 18: (rows(), lm(2)), 19: (rows(), lm(3)), 20: (rows(), lm(4))}
        _, lost = self.run_main(20, feed)
        self.assertEqual(lost, [])
        self.assertIn("404", self.data("gaps.json")["17"]["reason"])

    def test_sanity_abort_is_a_gap(self):
        feed = {17: (rows(10), lm(1)), 18: (rows(), lm(2)), 19: (rows(), lm(3)), 20: (rows(), lm(4))}
        _, lost = self.run_main(20, feed)
        self.assertEqual(lost, [17])
        self.assertIn("car stations", self.data("gaps.json")["17"]["reason"])

    def test_jump_of_two_still_reports_the_lost_generation_once(self):
        feed = {15: (rows(), lm(1)), 16: TimeoutError("slow"), 17: (rows(), lm(3)), 18: (rows(), lm(4))}
        _, lost = self.run_main(18, feed)
        self.assertEqual(lost, [])
        self.assertFalse(self.data("gaps.json")["16"]["final"])
        feed.update({19: (rows(), lm(5)), 20: (rows(), lm(6)), 21: (rows(), lm(7))})
        _, lost = self.run_main(21, feed)
        self.assertEqual(lost, [16])
        self.assertTrue(self.data("gaps.json")["16"]["final"])
        feed[22] = (rows(), lm(8))
        _, lost = self.run_main(22, feed)
        self.assertEqual(lost, [])

    def test_jump_past_a_404_is_final_but_not_fatal(self):
        err = urllib.error.HTTPError("u", 404, "nf", {}, io.BytesIO())
        feed = {15: (rows(), lm(1)), 16: err, 17: (rows(), lm(3)), 18: (rows(), lm(4)),
                19: (rows(), lm(5)), 20: (rows(), lm(6)), 21: (rows(), lm(7))}
        self.run_main(18, feed)
        _, lost = self.run_main(21, feed)
        self.assertEqual(lost, [])
        self.assertTrue(self.data("gaps.json")["16"]["final"])

    def test_edge_generation_is_reported_once_over_two_runs(self):
        feed = {17: TimeoutError("slow"), 18: (rows(), lm(2)), 19: (rows(), lm(3)), 20: (rows(), lm(4))}
        _, first = self.run_main(20, feed)
        _, second = self.run_main(20, feed)
        self.assertEqual((first, second), ([17], []))


class Lookback(Base):
    def test_a_day_without_runs_is_filled_in(self):
        # GitHub's own schedule alone left 4 to 6 hours between runs (20-21/12/2026); the next run must fetch them all
        collect.snapshot(self.root, 76, rows(), lm(4))
        feed = {g: (rows(), lm(g % 24)) for g in range(76, 101)}
        wrote, lost = self.run_main(100, feed)
        self.assertEqual((wrote, lost), (24, []))
        self.assertTrue(all(collect.has_snapshot(self.root, g) for g in range(77, 101)))

    def test_second_run_with_nothing_new_writes_nothing(self):
        # the lookback size does not matter here; a small one keeps the test fast
        p = mock.patch.object(collect, "LOOKBACK", 3)
        p.start()
        self.addCleanup(p.stop)
        feed = {g: (rows(), lm(g % 24)) for g in range(97, 101)}
        self.run_main(100, feed)
        before = {n: os.path.getmtime(os.path.join(self.root, "data", n)) for n in os.listdir(os.path.join(self.root, "data"))}
        fetched = []

        def no_fetch(url):
            fetched.append(url)
            raise AssertionError("nothing should be downloaded")
        with mock.patch.object(collect, "fetch", no_fetch), mock.patch.object(collect, "latest_generation", lambda: 100):
            self.assertEqual(collect.main(self.root), (0, []))
        after = {n: os.path.getmtime(os.path.join(self.root, "data", n)) for n in os.listdir(os.path.join(self.root, "data"))}
        self.assertEqual((before, fetched), (after, []))


class AcceptDrop(Base):
    def test_drop_aborts_unless_accepted(self):
        collect.snapshot(self.root, 10, rows(1200), lm(1))
        with mock.patch.dict(os.environ, {"ACCEPT_DROP": "0"}):
            with self.assertRaises(collect.Abort):
                collect.snapshot(self.root, 11, rows(1050), lm(2))
        with mock.patch.dict(os.environ, {"ACCEPT_DROP": "1"}):
            self.assertTrue(collect.snapshot(self.root, 11, rows(1050), lm(2)))

    def test_accept_drop_does_not_bypass_min_cars(self):
        collect.snapshot(self.root, 10, rows(1200), lm(1))
        with mock.patch.dict(os.environ, {"ACCEPT_DROP": "1"}):
            with self.assertRaises(collect.Abort):
                collect.snapshot(self.root, 11, rows(500), lm(2))


if __name__ == "__main__":
    unittest.main()
