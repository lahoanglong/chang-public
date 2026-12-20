"""Build the app's bundled station data from the hourly history in data/.

Outputs (into app-web/data/):
  stations-seed.json  latest snapshot, compact rows, so the app works before its first download
  stats.json          per station: uptime %, busy %, busy share per hour of day (Vietnam time)
"""
import datetime
import glob
import gzip
import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.environ.get("CHANG_DATA") or os.path.join(ROOT, "data")
OUT = os.environ.get("CHANG_OUT") or os.path.join(ROOT, "app-web", "data")
LIVE = set("ABIO")


def load_snapshots(days=None):
    files = sorted(glob.glob(os.path.join(DATA, "history", "*", "*.json.gz")))
    snaps = []
    for f in files:
        day = os.path.basename(os.path.dirname(f))
        hour = int(os.path.basename(f)[:2])
        with gzip.open(f, "rb") as fh:
            d = json.loads(fh.read())
        snaps.append((day, hour, d))
    snaps.sort(key=lambda x: (x[0], x[1], x[2]["gen"]))
    if days:
        cutoff = (datetime.date.fromisoformat(snaps[-1][0]) - datetime.timedelta(days=days)).isoformat()
        snaps = [s for s in snaps if s[0] > cutoff]
    return snaps


def main(days=30, stats_only=False):
    index = json.load(open(os.path.join(DATA, "index.json"), encoding="utf-8"))
    stations = json.load(open(os.path.join(DATA, "stations.json"), encoding="utf-8"))
    snaps = load_snapshots(days)
    if not snaps:
        sys.exit("no history")
    n_ids = len(index)
    seen = [0] * n_ids
    up = [0] * n_ids
    busy = [0] * n_ids
    hour_ok = [[0] * 24 for _ in range(n_ids)]
    hour_busy = [[0] * 24 for _ in range(n_ids)]
    for _, hour, d in snaps:
        s = d["s"]
        for i, c in enumerate(s):
            if c not in LIVE:
                continue
            seen[i] += 1
            if c in "AB":
                up[i] += 1
                hour_ok[i][hour] += 1
                if c == "B":
                    busy[i] += 1
                    hour_busy[i][hour] += 1
    stats = {}
    for i, sid in enumerate(index):
        if seen[i] < 6:
            continue
        hourly = "".join(
            str(min(9, round(10 * hour_busy[i][h] / hour_ok[i][h]))) if hour_ok[i][h] else "0" for h in range(24)
        )
        stats[sid] = [round(100 * up[i] / seen[i]), round(100 * busy[i] / seen[i]), hourly]
    first, last = snaps[0], snaps[-1]
    to_iso = lambda sn: f"{sn[0]}T{sn[1]:02d}:00:00+07:00"
    os.makedirs(OUT, exist_ok=True)
    with open(os.path.join(OUT, "stats.json"), "w", encoding="utf-8") as f:
        json.dump({"from": to_iso(first), "to": to_iso(last), "n": len(snaps), "s": stats}, f, separators=(",", ":"))

    if stats_only:
        print(f"snapshots={len(snaps)} {to_iso(first)} -> {to_iso(last)} stats={len(stats)}")
        return
    latest = last[2]
    rows = []
    for i, sid in enumerate(index):
        c = latest["s"][i] if i < len(latest["s"]) else "-"
        if c == "-" or sid not in stations:
            continue
        name, addr, lat, lng, open_date, access = stations[sid]
        rows.append([sid, name, addr, lat, lng, c, open_date, access])
    seed = {"gen": latest["gen"], "lm": latest["lm"], "fetchedAt": None, "rows": rows}
    with open(os.path.join(OUT, "stations-seed.json"), "w", encoding="utf-8") as f:
        json.dump(seed, f, ensure_ascii=False, separators=(",", ":"))
    print(f"snapshots={len(snaps)} {to_iso(first)} -> {to_iso(last)} stats={len(stats)} seed_rows={len(rows)}")


if __name__ == "__main__":
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    main(int(args[0]) if args else 30, stats_only="--stats-only" in sys.argv)
