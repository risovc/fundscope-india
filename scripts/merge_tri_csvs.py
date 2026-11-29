#!/usr/bin/env python3
"""
FundScope India — Official Nifty Indices TRI CSV Merger Helper
Zero external dependencies (Python 3.9+ stdlib only).

Because https://www.niftyindices.com/reports/historical-data caps each Total Returns Index
(TRI) CSV download to 1 year (365 days), drop all yearly CSV files for a single index into
a folder and run this script to merge, deduplicate, and sort them into a single clean
`Date,TRI` CSV inside `data/benchmarks/`.

Usage:
  python3 scripts/merge_tri_csvs.py ~/Downloads/nifty50_chunks/ data/benchmarks/NIFTY50_TRI.csv
  python3 scripts/merge_tri_csvs.py file1.csv file2.csv ... -o data/benchmarks/NIFTY500_TRI.csv
"""

from __future__ import annotations

import argparse
import csv
import glob
import os
import sys
from datetime import datetime

DATE_FORMATS = (
    "%d %b %Y",
    "%d-%b-%Y",
    "%d %B %Y",
    "%d-%B-%Y",
    "%d-%m-%Y",
    "%Y-%m-%d",
    "%d/%m/%Y",
    "%m/%d/%Y",
)


def parse_nse_date(raw: str) -> str | None:
    s = raw.strip().strip('"').strip("'")
    if not s:
        return None
    for fmt in DATE_FORMATS:
        try:
            return datetime.strptime(s, fmt).strftime("%Y-%m-%d")
        except ValueError:
            continue
    return None


def parse_tri_csv(path: str) -> dict[str, float]:
    """Parse an NSE / Nifty Indices TRI CSV into { 'YYYY-MM-DD': tri_float }."""
    rows: dict[str, float] = {}
    with open(path, "r", encoding="utf-8-sig", newline="") as fp:
        reader = csv.reader(fp)
        header = None
        idx_date = -1
        idx_val = -1

        for raw_row in reader:
            if not raw_row or all(not c.strip() for c in raw_row):
                continue
            cells = [c.strip() for c in raw_row]

            if header is None:
                lower = [c.lower() for c in cells]
                for i, col in enumerate(lower):
                    if "date" in col:
                        idx_date = i
                    elif "total returns" in col or col == "tri" or "tri" in col or "close" in col or "value" in col:
                        idx_val = i
                if idx_date >= 0 and idx_val >= 0:
                    header = cells
                    continue
                # Fallback if CSV has no header and 2 columns (Date, Value)
                if len(cells) >= 2 and parse_nse_date(cells[0]) is not None:
                    header = ["Date", "TRI"]
                    idx_date, idx_val = 0, 1
                else:
                    continue

            if idx_date >= len(cells) or idx_val >= len(cells):
                continue
            iso_dt = parse_nse_date(cells[idx_date])
            if not iso_dt:
                continue
            val_str = cells[idx_val].replace(",", "").strip()
            try:
                val = float(val_str)
            except ValueError:
                continue
            if val > 0:
                rows[iso_dt] = round(val, 4)

    return rows


def merge_tri_sources(inputs: list[str], output_path: str) -> int:
    csv_files: list[str] = []
    for item in inputs:
        if os.path.isdir(item):
            csv_files.extend(sorted(glob.glob(os.path.join(item, "*.csv"))))
        elif os.path.isfile(item):
            csv_files.append(item)
        else:
            csv_files.extend(sorted(glob.glob(item)))

    if not csv_files:
        print("Error: No CSV files found in the provided input path(s).", file=sys.stderr)
        return 1

    merged: dict[str, float] = {}
    for fpath in csv_files:
        parsed = parse_tri_csv(fpath)
        print(f"  Read {len(parsed):>4} daily TRI rows from {os.path.basename(fpath)}")
        merged.update(parsed)

    if not merged:
        print("Error: Could not parse any valid Date + TRI rows from the CSV files.", file=sys.stderr)
        return 1

    sorted_dates = sorted(merged.keys())
    os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)
    with open(output_path, "w", encoding="utf-8", newline="") as fp:
        writer = csv.writer(fp)
        writer.writerow(["Date", "TRI"])
        for dt in sorted_dates:
            writer.writerow([dt, f"{merged[dt]:.4f}"])

    print(
        f"[OK] Wrote {len(sorted_dates):,} merged daily TRI rows "
        f"({sorted_dates[0]} -> {sorted_dates[-1]}) to {output_path}"
    )
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Merge yearly Nifty Indices TRI CSV chunks into one clean data/benchmarks/<INDEX>.csv"
    )
    parser.add_argument("inputs", nargs="+", help="Folder of CSVs or list of CSV file paths")
    parser.add_argument("-o", "--output", help="Output CSV path (e.g. data/benchmarks/NIFTY50_TRI.csv)")
    args = parser.parse_args()

    inputs = list(args.inputs)
    output = args.output
    if not output:
        if len(inputs) >= 2 and inputs[-1].lower().endswith(".csv") and not os.path.isdir(inputs[-1]):
            output = inputs.pop()
        else:
            parser.error("Provide an output CSV path via -o or as the final argument.")

    return merge_tri_sources(inputs, output)


if __name__ == "__main__":
    raise SystemExit(main())
