"""Hourly snapshot of VinFast charging-station status.

Stores one compact file per VinFast generation:
  data/history/YYYY-MM-DD/HH-<gen>.json.gz  -> {"gen", "lm", "n", "s"}
where "s" is a string with one status letter per station, aligned to data/index.json
(an append-only list of station ids, so old snapshots stay valid when stations are added).
Station details (name, address, coordinates, planned opening date) live in data/stations.json
and are rewritten only when something changes.
The newest snapshot is also kept uncompressed at data/latest.json, a fixed path for the app.
data/stations.gen.json holds the generation that last wrote data/stations.json, so a gap fill of an older
generation never overwrites newer details (stations.json itself must stay a plain id -> record map).
data/gaps.json lists generations that failed and why; a non-404 failure on the last lookback attempt makes the run exit 1.

Env ACCEPT_DROP=1: skip the "station count fell more than 10%" check for one run. Use it after VinFast
permanently removes stations (otherwise every run aborts); the workflow_dispatch input accept_drop sets it.
"""
import datetime
import email.utils
import glob
import gzip
import json
import os
import re
import sys
import urllib.error
import time
import urllib.request

BASE = "https://static-cms-prod.vinfastauto.com/locators/"
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36"
CODE = {"ACTIVE": "A", "BUSY": "B", "INACTIVE": "I", "UNAVAILABLE": "U", "OUTOFSERVICE": "O"}
UTC = datetime.timezone.utc
VN = datetime.timezone(datetime.timedelta(hours=7))

# About one generation an hour; a day of lookback lets GitHub's irregular schedule alone (gaps of 4-6 h seen)
# fill every missed hour. Generations already saved cost one local glob each, nothing is downloaded again.
LOOKBACK = 24
MIN_CARS = 1000
MIN_KEPT = 0.9
MAX_UNKNOWN = 0.02
MAX_SKIPPED = 0.01


class Abort(Exception):
    pass


def fetch(url):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept-Encoding": "gzip"})
    with urllib.request.urlopen(req, timeout=180) as r:
        raw = r.read()
        lm = r.headers.get("Last-Modified")
    if raw[:2] == b"\x1f\x8b":
        raw = gzip.decompress(raw)
    return raw, lm


def exists(url):
    req = urllib.request.Request(url, method="HEAD", headers={"User-Agent": UA})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status == 200
    except urllib.error.HTTPError:
        return False


def latest_generation():
    # Some CDN edges (seen from GitHub runners) serve a meta file hours old; newer gens are sequential, so probe forward.
    gen = int(json.loads(fetch(f"{BASE}locators-meta.json?t={int(time.time())}")[0])["generation"])
    for _ in range(48):
        if not exists(f"{BASE}locators-{gen + 1}.json.gz"):
            break
        gen += 1
    return gen


def load_json(path, default):
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    return default


def save_json(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
    os.replace(tmp, path)


def text(v):
    return v.strip() if isinstance(v, str) else ""


def station_record(r):
    lat, lng = float(r["lat"]), float(r["lng"])
    if not (-90 <= lat <= 90 and -180 <= lng <= 180):
        raise ValueError("coordinates out of range")
    return [
        text(r.get("name")),
        text(r.get("address")),
        round(lat, 6),
        round(lng, 6),
        r.get("charging_avaiable_date"),
        r.get("access_type"),
    ]


def parse_time(lm):
    if not lm:
        raise Abort("no Last-Modified header")
    try:
        t = email.utils.parsedate_to_datetime(lm)
    except (TypeError, ValueError) as e:
        raise Abort(f"bad Last-Modified {lm!r}") from e
    if t.tzinfo is None:
        t = t.replace(tzinfo=UTC)
    return t.astimezone(VN)


def car_stations(rows):
    """Valid car-charging rows as {id: (record, status letter)}; also (skipped, considered) row counts."""
    cars = {}
    skipped = considered = 0
    for r in rows:
        if not isinstance(r, dict):
            skipped += 1
            considered += 1
            continue
        if r.get("category_slug") != "car_charging_station":
            continue
        considered += 1
        sid = r.get("entity_id")
        if not isinstance(sid, str) or not sid:
            skipped += 1
            continue
        try:
            rec = station_record(r)
        except (KeyError, TypeError, ValueError):
            skipped += 1
            continue
        st = r.get("charging_status")
        cars[sid] = (rec, CODE.get(st, "?") if isinstance(st, str) else "?")
    return cars, skipped, considered


def reference_count(root, gen):
    """Stations present in the newest stored snapshot older than gen, or None if there is none."""
    best = None
    for p in glob.glob(os.path.join(root, "data", "history", "*", "*.json.gz")):
        m = re.match(r"\d+-(\d+)\.json\.gz$", os.path.basename(p))
        if m and int(m.group(1)) < gen and (best is None or int(m.group(1)) > best[0]):
            best = (int(m.group(1)), p)
    if best is None:
        return None
    with gzip.open(best[1], "rt", encoding="utf-8") as f:
        s = json.load(f)["s"]
    return len(s) - s.count("-")


def has_snapshot(root, gen):
    return bool(glob.glob(os.path.join(root, "data", "history", "*", f"??-{gen}.json.gz")))


def snapshot(root, gen, rows, lm):
    t = parse_time(lm)
    day_dir = os.path.join(root, "data", "history", t.strftime("%Y-%m-%d"))
    out = os.path.join(day_dir, f"{t.strftime('%H')}-{gen}.json.gz")
    if os.path.exists(out):
        return False

    cars, skipped, considered = car_stations(rows)
    n = len(cars)
    if skipped > MAX_SKIPPED * considered:
        raise Abort(f"{skipped} of {considered} rows malformed")
    if n < MIN_CARS:
        raise Abort(f"only {n} car stations (min {MIN_CARS})")
    ref = reference_count(root, gen)
    if ref is not None and n < MIN_KEPT * ref and os.environ.get("ACCEPT_DROP") != "1":
        raise Abort(f"{n} car stations vs {ref} in the previous snapshot")
    unknown = sum(1 for _, c in cars.values() if c == "?")
    if unknown > MAX_UNKNOWN * n:
        raise Abort(f"{unknown} of {n} stations have an unknown status")

    index_path = os.path.join(root, "data", "index.json")
    stations_path = os.path.join(root, "data", "stations.json")
    gen_path = os.path.join(root, "data", "stations.gen.json")
    index = load_json(index_path, [])
    stations = load_json(stations_path, {})
    saved_gen = load_json(gen_path, {}).get("gen", -1)
    newer = gen > saved_gen
    known = set(index)
    changed = False
    for sid, (rec, _) in cars.items():
        if sid not in known:
            index.append(sid)
            known.add(sid)
            changed = True
        if sid not in stations or (newer and stations[sid] != rec):
            stations[sid] = rec
            changed = True
    if newer:
        changed = True
    s = "".join(cars[sid][1] if sid in cars else "-" for sid in index)
    payload = json.dumps({"gen": gen, "lm": lm, "n": len(index), "s": s}, separators=(",", ":")).encode()

    if changed:
        os.makedirs(os.path.dirname(index_path), exist_ok=True)
        save_json(index_path, index)
        save_json(stations_path, stations)
        if newer:
            save_json(gen_path, {"gen": gen})
    os.makedirs(day_dir, exist_ok=True)
    tmp = out + ".tmp"
    try:
        # filename=out keeps the gzip header name the same as when the final path was opened directly
        with open(tmp, "wb") as fo, gzip.GzipFile(out, "wb", fileobj=fo, mtime=0) as f:
            f.write(payload)
        os.replace(tmp, out)
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise
    write_latest(root, gen, payload)
    return True


def write_latest(root, gen, payload):
    # A fixed path the phone polls (about 5 KB gzipped) instead of VinFast's 6 MB file; index.json only grows, so "s" stays aligned.
    path = os.path.join(root, "data", "latest.json")
    if load_json(path, {}).get("gen", -1) >= gen:
        return
    tmp = path + ".tmp"
    with open(tmp, "wb") as f:
        f.write(payload)
    os.replace(tmp, path)


def main(root, backfill=None):
    if os.path.exists(os.path.join(root, "data", "history")) and not os.path.exists(os.path.join(root, "data", "index.json")):
        sys.exit("data/history exists but data/index.json is missing; refusing to rebuild the index")
    try:
        latest = latest_generation()
    except Exception as e:
        sys.exit(f"meta: {e!r}")
    gens = range(latest - (LOOKBACK if backfill is None else backfill), latest + 1)
    wrote = 0
    gaps_path = os.path.join(root, "data", "gaps.json")
    gaps = load_json(gaps_path, {})
    gaps_before = json.dumps(gaps, sort_keys=True)
    lost = []
    for gen in gens:
        if has_snapshot(root, gen):
            gaps.pop(str(gen), None)
            print(gen, "already saved")
            continue
        try:
            raw, lm = fetch(f"{BASE}locators-{gen}.json.gz")
            rows = json.loads(raw)["data"]
            del raw
            if not isinstance(rows, list):
                raise ValueError("'data' is not a list")
            saved = snapshot(root, gen, rows, lm)
            del rows
        except Exception as e:
            if backfill is None:
                if gen == latest:
                    sys.exit(f"{gen}: {type(e).__name__}: {e}")
                is_404 = isinstance(e, urllib.error.HTTPError) and e.code == 404
                reason = f"{type(e).__name__}: {e}"
                if not is_404:
                    print(gen, "skip", reason)
                # at or past the window edge this run is the generation's last attempt; a jump of 2+ in `latest`
                # can leave the edge behind, so the sweep after the loop catches ledger entries that left the window
                final = gen <= latest - LOOKBACK
                prev = gaps.get(str(gen))
                # a second run with the same latest generation (hourly dispatch plus GitHub's schedule) has nothing new
                # to record or report
                if prev is None or prev.get("reason") != reason or prev.get("final") != final:
                    gaps[str(gen)] = {"reason": reason, "final": final, "at": datetime.datetime.now(UTC).strftime("%Y-%m-%dT%H:%MZ")}
                    if final and not is_404 and not (prev and prev.get("final")):
                        lost.append(gen)
                continue  # old generations disappear after ~8 days
            print(gen, "skip", e)
            continue
        gaps.pop(str(gen), None)
        if saved:
            wrote += 1
            print(gen, lm, "saved")
        else:
            print(gen, "already saved")
    if backfill is None:
        for key, entry in gaps.items():
            if int(key) < latest - LOOKBACK and not entry.get("final"):
                entry["final"] = True
                if "HTTP Error 404" not in entry.get("reason", ""):
                    lost.append(int(key))
        lost.sort()
    if json.dumps(gaps, sort_keys=True) != gaps_before:
        os.makedirs(os.path.dirname(gaps_path), exist_ok=True)
        save_json(gaps_path, gaps)
    if lost:
        print("permanent gaps:", lost)
    return wrote, lost


if __name__ == "__main__":
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    args = sys.argv[1:]
    if args and args[0] == "--backfill":
        main(root, int(args[1]))
    else:
        _, lost = main(root)
        if lost:
            sys.exit(f"generations lost for good: {lost}")
