#!/usr/bin/env bash
# Hourly snapshot; per-station stats once a day (first run from 03:00 Vietnam time), when missing or when forced.
# A second run in the same hour saves nothing new and does not rebuild the stats (see collector/stats_due.py).
set -euo pipefail
python collector/collect.py
due=0
python collector/stats_due.py data/stats.json || due=$?
if [ "$due" = 0 ]; then
  CHANG_DATA=data CHANG_OUT=data python collector/build_stats.py 30 --stats-only
elif [ "$due" != 3 ]; then
  exit "$due"
fi
