"""Exit 0 when data/stats.json should be rebuilt, 3 when not (a crash exits 1, so it cannot pass for "not due").

Due when the file is missing or unreadable, when FORCE_STATS=1, or once a day: from 03:00 Vietnam time, if the
newest snapshot it was built from ("to") is from an earlier Vietnam day. A second run in the same hour (the hourly
dispatch plus GitHub's own schedule) therefore does not rebuild it, and a day whose 03:00 run never happened still
gets its rebuild at the next run.
"""
import datetime
import json
import os
import sys

VN = datetime.timezone(datetime.timedelta(hours=7))
DAILY_HOUR = 3
NOT_DUE = 3


def due(path, now, force=False):
    if force:
        return True
    try:
        with open(path, encoding="utf-8") as f:
            built_for = json.load(f)["to"][:10]
    except (OSError, ValueError, KeyError, TypeError):
        return True
    local = now.astimezone(VN)
    return local.hour >= DAILY_HOUR and built_for < local.date().isoformat()


if __name__ == "__main__":
    path = sys.argv[1] if len(sys.argv) > 1 else os.path.join("data", "stats.json")
    now = datetime.datetime.now(datetime.timezone.utc)
    sys.exit(0 if due(path, now, os.environ.get("FORCE_STATS") == "1") else NOT_DUE)
