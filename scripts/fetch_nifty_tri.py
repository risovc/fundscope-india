#!/usr/bin/env python3
"""
FundScope India — Official NSE Nifty TRI Auto-Downloader for macOS / Linux
Zero external pip dependencies (Python 3.9+ stdlib only).

Fetches official daily Total Returns Index (TRI) history from 2013-01-01 to today
from https://www.niftyindices.com/Backpage.aspx/getTotalReturnIndexString in polite
1-year chunks and writes clean, merged, deduplicated `Date,TRI` CSVs into:
  data/benchmarks/NIFTY50_TRI.csv
  data/benchmarks/NIFTY500_TRI.csv
  data/benchmarks/NIFTY_MID150_TRI.csv
  data/benchmarks/NIFTY_SMALL250_TRI.csv

Usage (run from inside your fundscope-india repo folder on Mac):
  python3 scripts/fetch_nifty_tri.py
"""

from __future__ import annotations

import argparse
import csv
import http.cookiejar
import json
import os
import sys
import time
import urllib.error
import urllib.request
from datetime import date, datetime

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.join(ROOT_DIR, "data", "benchmarks")

PAGE_URL = "https://www.niftyindices.com/reports/historical-data"
API_URL = "https://www.niftyindices.com/Backpage.aspx/getTotalReturnIndexString"

# Output filename -> list of canonical NSE index name candidates (tried in order)
INDICES: list[tuple[str, list[str]]] = [
    ("NIFTY50_TRI.csv", ["NIFTY 50"]),
    ("NIFTY500_TRI.csv", ["NIFTY 500"]),
    ("NIFTY_MID150_TRI.csv", ["NIFTY MIDCAP 150", "NIFTY MIDCAP150"]),
    ("NIFTY_SMALL250_TRI.csv", ["NIFTY SMALLCAP 250", "NIFTY SMALL CAP 250"]),
]

HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    ),
    "Accept": "application/json, text/javascript, */*; q=0.01",
    "Accept-Language": "en-IN,en-US;q=0.9,en;q=0.8",
    "Origin": "https://www.niftyindices.com",
    "Referer": PAGE_URL,
    "X-Requested-With": "XMLHttpRequest",
}

DATE_FORMATS = (
    "%d %b %Y",
    "%d-%b-%Y",
    "%d %B %Y",
    "%d-%B-%Y",
    "%d-%m-%Y",
    "%Y-%m-%d",
    "%d/%m/%Y",
)


def parse_nse_date(raw: str) -> str | None:
    s = str(raw or "").strip().strip('"').strip("'")
    for fmt in DATE_FORMATS:
        try:
            return datetime.strptime(s, fmt).strftime("%Y-%m-%d")
        except ValueError:
            continue
    return None


def parse_tri_payload(raw_json_text: str) -> dict[str, float]:
    """Parse ASP.NET ASMX response `{ "d": "[{...}, ...]" }` into { 'YYYY-MM-DD': tri }."""
    outer = json.loads(raw_json_text)
    inner = outer.get("d", outer)
    if isinstance(inner, str):
        inner = inner.strip()
        if not inner:
            return {}
        inner = json.loads(inner)
    if not isinstance(inner, list):
        return {}

    rows: dict[str, float] = {}
    for rec in inner:
        if not isinstance(rec, dict):
            continue
        dt_raw = rec.get("Date") or rec.get("HistoricalDate") or rec.get("DATE") or rec.get("date")
        val_raw = (
            rec.get("TotalReturnsIndex")
            or rec.get("Total Returns Index")
            or rec.get("TOTAL_RETURNS_INDEX")
            or rec.get("TRI")
            or rec.get("Close")
        )
        iso_dt = parse_nse_date(dt_raw)
        if not iso_dt or val_raw in (None, "", "-"):
            continue
        try:
            val = float(str(val_raw).replace(",", "").strip())
        except ValueError:
            continue
        if val > 0:
            rows[iso_dt] = round(val, 4)
    return rows


def build_yearly_windows(start_year: int = 2013, end_date: date | None = None) -> list[tuple[str, str]]:
    """Build 1-year `DD-MMM-YYYY` date ranges from `start_year` through `end_date`."""
    today = end_date or date.today()
    windows: list[tuple[str, str]] = []
    for yr in range(start_year, today.year + 1):
        s = date(yr, 1, 1)
        e = today if yr == today.year else date(yr, 12, 31)
        windows.append((s.strftime("%d-%b-%Y"), e.strftime("%d-%b-%Y")))
    return windows


def make_opener() -> urllib.request.OpenerDirector:
    jar = http.cookiejar.CookieJar()
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
    # Warm up session cookies from the public historical-data page
    req = urllib.request.Request(PAGE_URL, headers={"User-Agent": HEADERS["User-Agent"], "Accept": "text/html"})
    try:
        with opener.open(req, timeout=20) as resp:
            resp.read(4096)
    except Exception as exc:
        print(f"[WARN] Cookie warm-up returned: {exc} (continuing anyway)", flush=True)
    return opener


def fetch_chunk(opener: urllib.request.OpenerDirector, index_name: str, start_str: str, end_str: str) -> dict[str, float]:
    cinfo = f"{{'name':'{index_name}','startDate':'{start_str}','endDate':'{end_str}','indexName':'{index_name}'}}"
    body = json.dumps({"cinfo": cinfo}).encode("utf-8")
    req = urllib.request.Request(
        API_URL,
        data=body,
        headers={**HEADERS, "Content-Type": "application/json; charset=UTF-8"},
        method="POST",
    )
    for attempt in range(3):
        try:
            with opener.open(req, timeout=25) as resp:
                text = resp.read().decode("utf-8", errors="replace")
                return parse_tri_payload(text)
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as exc:
            if attempt == 2:
                print(f"    [WARN] Failed {index_name} ({start_str} -> {end_str}): {exc}", file=sys.stderr, flush=True)
                return {}
            time.sleep(1.5 * (attempt + 1))
    return {}


def load_existing_csv(path: str) -> dict[str, float]:
    rows: dict[str, float] = {}
    if not os.path.isfile(path):
        return rows
    with open(path, "r", encoding="utf-8-sig", newline="") as fp:
        reader = csv.reader(fp)
        for raw in reader:
            if len(raw) < 2:
                continue
            dt = parse_nse_date(raw[0])
            if not dt:
                continue
            try:
                val = float(raw[1].replace(",", "").strip())
                if val > 0:
                    rows[dt] = round(val, 4)
            except ValueError:
                continue
    return rows


def main() -> int:
    parser = argparse.ArgumentParser(description="Fetch Official NSE TRI daily history CSVs")
    parser.add_argument("--incremental", action="store_true", help="Only fetch the last 2 years and merge into existing CSVs")
    args = parser.parse_args()

    os.makedirs(OUT_DIR, exist_ok=True)
    opener = make_opener()
    start_year = max(2013, date.today().year - 1) if args.incremental else 2013
    windows = build_yearly_windows(start_year=start_year)
    print(f"Fetching Official NSE Total Returns Index (TRI) across {len(windows)} yearly windows ({start_year} -> today)...\n", flush=True)

    succeeded = 0
    for filename, name_candidates in INDICES:
        out_path = os.path.join(OUT_DIR, filename)
        merged: dict[str, float] = load_existing_csv(out_path) if args.incremental else {}
        active_name = name_candidates[0]

        # Probe latest full year to confirm exact NSE dropdown spelling
        probe_start, probe_end = windows[-2] if len(windows) >= 2 else windows[-1]
        for cand in name_candidates:
            probe_rows = fetch_chunk(opener, cand, probe_start, probe_end)
            if probe_rows:
                active_name = cand
                merged.update(probe_rows)
                break
            time.sleep(0.5)

        if not merged:
            print(f"[FAIL] Could not fetch {filename} (tried {name_candidates}). Site may require browser session — use the Browser Console snippet.", file=sys.stderr, flush=True)
            continue

        print(f"[{filename}] Downloading '{active_name}'...", flush=True)
        for s_str, e_str in windows:
            if (s_str, e_str) == (probe_start, probe_end):
                continue
            chunk = fetch_chunk(opener, active_name, s_str, e_str)
            merged.update(chunk)
            print(f"  {s_str} -> {e_str}: {len(chunk):>3} rows (total: {len(merged):,})", flush=True)
            time.sleep(0.6)

        sorted_dates = sorted(merged.keys())
        with open(out_path, "w", encoding="utf-8", newline="") as fp:
            writer = csv.writer(fp)
            writer.writerow(["Date", "TRI"])
            for dt in sorted_dates:
                writer.writerow([dt, f"{merged[dt]:.4f}"])

        print(f"  [OK] Saved {len(sorted_dates):,} daily TRI rows ({sorted_dates[0]} -> {sorted_dates[-1]}) -> {out_path}\n", flush=True)
        succeeded += 1

    if succeeded == 0:
        print("No indices downloaded directly via Python (likely Akamai browser-cookie check). Use the Browser Console snippet instead.", file=sys.stderr)
        return 1

    print(f"Done! {succeeded}/{len(INDICES)} official NSE TRI CSVs saved to {OUT_DIR}.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
