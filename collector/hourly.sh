#!/usr/bin/env bash
# Hourly snapshot; per-station stats once a day (03:20 Vietnam time) or when missing.
set -euo pipefail
python collector/collect.py
if [ "$(date -u +%H)" = "20" ] || [ ! -f data/stats.json ] || [ "${FORCE_STATS:-}" = "1" ]; then
  CHANG_DATA=data CHANG_OUT=data python collector/build_stats.py 30 --stats-only
fi
