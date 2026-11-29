#!/usr/bin/env python3
"""
FundScope India — Live AMFI / mfapi.in Historical NAV Sync Pipeline (Zero-Dependency)

Run locally (with internet) or automatically via `.github/workflows/update-amfi-data.yml`
to populate `data/mf-universe.json` with 100% real AMFI Direct-Growth historical NAVs.

Features:
  - Uses Python 3 stdlib only (no pip installs required).
  - Pulls full daily NAV history from `https://api.mfapi.in/mf/{scheme_code}` and samples
    the first valid trading day of each calendar month onto a unified monthly grid.
  - Preserves closed/merged scheme histories (when a scheme stops updating before the latest
    month, marks it `status: "merged_or_closed"` with its final NAV date to prevent
    survivorship bias!).
  - Flips `meta.mode` to `"live_amfi"` so the web UI automatically displays LIVE AMFI DATA.
"""

from __future__ import annotations

import json
import os
import sys
import time
import urllib.error
import urllib.request
from datetime import date, datetime

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_PATH = os.path.join(ROOT_DIR, "data", "mf-universe.json")

# Curated deduplicated official AMFI Direct-Growth scheme catalog across all 7 SEBI categories.
AMFI_CATALOG = [
    # Large Cap
    dict(code="120716", cat="Large Cap", isIndex=True,  ter=0.18, aumCr=21500, mgrYrs=8.0, style="Nifty 50 Passive Index", taxClass="equity"),
    dict(code="119063", cat="Large Cap", isIndex=True,  ter=0.20, aumCr=18200, mgrYrs=7.5, style="Nifty 50 Passive Index", taxClass="equity"),
    dict(code="120586", cat="Large Cap", isIndex=False, ter=0.86, aumCr=63000, mgrYrs=9.0, style="Core Large Cap", taxClass="equity"),
    dict(code="118825", cat="Large Cap", isIndex=False, ter=0.55, aumCr=39500, mgrYrs=8.0, style="Quality Large Cap", taxClass="equity"),
    dict(code="119598", cat="Large Cap", isIndex=False, ter=0.82, aumCr=51000, mgrYrs=7.5, style="GARP Large Cap", taxClass="equity"),
    dict(code="120503", cat="Large Cap", isIndex=False, ter=0.69, aumCr=32500, mgrYrs=6.0, style="Growth Large Cap", taxClass="equity"),
    dict(code="118278", cat="Large Cap", isIndex=False, ter=0.48, aumCr=14500, mgrYrs=6.5, style="Quality Large Cap", taxClass="equity"),
    # Flexi Cap
    dict(code="147622", cat="Flexi Cap", isIndex=True,  ter=0.20, aumCr=2400,  mgrYrs=5.0, style="Nifty 500 Passive Index", taxClass="equity"),
    dict(code="122639", cat="Flexi Cap", isIndex=False, ter=0.62, aumCr=82000, mgrYrs=11.0, style="Value + Global Quality", taxClass="equity"),
    dict(code="118955", cat="Flexi Cap", isIndex=False, ter=0.78, aumCr=64000, mgrYrs=7.0, style="Core Value Flexi", taxClass="equity"),
    dict(code="120166", cat="Flexi Cap", isIndex=False, ter=0.62, aumCr=50500, mgrYrs=9.0, style="GARP Flexi", taxClass="equity"),
    dict(code="120843", cat="Flexi Cap", isIndex=False, ter=0.63, aumCr=7400,  mgrYrs=5.5, style="Tactical Quant Momentum", taxClass="equity"),
    dict(code="120722", cat="Flexi Cap", isIndex=False, ter=1.08, aumCr=26000, mgrYrs=8.0, style="Quality Growth", taxClass="equity"),
    dict(code="118531", cat="Flexi Cap", isIndex=False, ter=0.95, aumCr=17500, mgrYrs=6.5, style="Core Flexi", taxClass="equity"),
    # Mid Cap
    dict(code="147623", cat="Mid Cap",   isIndex=True,  ter=0.25, aumCr=2100,  mgrYrs=5.0, style="Nifty Midcap 150 Index", taxClass="equity"),
    dict(code="118989", cat="Mid Cap",   isIndex=False, ter=0.77, aumCr=76000, mgrYrs=10.0, style="GARP Midcap", taxClass="equity"),
    dict(code="119775", cat="Mid Cap",   isIndex=False, ter=0.45, aumCr=49000, mgrYrs=8.5, style="Core Midcap", taxClass="equity"),
    dict(code="120505", cat="Mid Cap",   isIndex=False, ter=0.55, aumCr=29000, mgrYrs=6.5, style="Quality Growth Midcap", taxClass="equity"),
    dict(code="127042", cat="Mid Cap",   isIndex=False, ter=0.65, aumCr=24000, mgrYrs=6.0, style="Concentrated Midcap", taxClass="equity"),
    dict(code="119718", cat="Mid Cap",   isIndex=False, ter=0.81, aumCr=21000, mgrYrs=7.0, style="Growth Midcap", taxClass="equity"),
    # Small Cap
    dict(code="147625", cat="Small Cap", isIndex=True,  ter=0.31, aumCr=1100,  mgrYrs=5.0, style="Nifty Smallcap 250 Index", taxClass="equity"),
    dict(code="118778", cat="Small Cap", isIndex=False, ter=0.68, aumCr=61000, mgrYrs=9.5, style="Diversified Small Cap", taxClass="equity"),
    dict(code="125497", cat="Small Cap", isIndex=False, ter=0.69, aumCr=33000, mgrYrs=10.0, style="Quality Small Cap", taxClass="equity"),
    dict(code="125354", cat="Small Cap", isIndex=False, ter=0.54, aumCr=24000, mgrYrs=7.5, style="Growth Small Cap", taxClass="equity"),
    dict(code="120828", cat="Small Cap", isIndex=False, ter=0.64, aumCr=27000, mgrYrs=6.0, style="Momentum Small Cap", taxClass="equity"),
    dict(code="130503", cat="Small Cap", isIndex=False, ter=0.71, aumCr=32000, mgrYrs=8.0, style="Value Small Cap", taxClass="equity"),
    # Hybrid / BAF
    dict(code="120377", cat="Hybrid / BAF", isIndex=False, ter=0.86, aumCr=60000, mgrYrs=9.0, style="Counter-Cyclical BAF", taxClass="equity"),
    dict(code="118968", cat="Hybrid / BAF", isIndex=False, ter=0.78, aumCr=93000, mgrYrs=9.5, style="Dynamic BAF", taxClass="equity"),
    dict(code="119551", cat="Hybrid / BAF", isIndex=False, ter=0.74, aumCr=72000, mgrYrs=8.5, style="Aggressive Hybrid", taxClass="equity"),
    dict(code="120594", cat="Hybrid / BAF", isIndex=False, ter=0.70, aumCr=49000, mgrYrs=8.0, style="Multi-Asset Allocation", taxClass="equity"),
    # Short Duration Debt
    dict(code="120251", cat="Short Duration Debt", isIndex=False, ter=0.35, aumCr=29000, mgrYrs=8.5, style="AAA Corporate Bond", taxClass="debt"),
    dict(code="119091", cat="Short Duration Debt", isIndex=False, ter=0.39, aumCr=15500, mgrYrs=8.0, style="AAA Short Duration", taxClass="debt"),
    dict(code="119800", cat="Short Duration Debt", isIndex=False, ter=0.36, aumCr=14800, mgrYrs=7.5, style="Short Duration Debt", taxClass="debt"),
    # Liquid & Arbitrage
    dict(code="119091_LIQ", cat="Liquid & Arbitrage", isIndex=False, ter=0.18, aumCr=65000, mgrYrs=9.0, style="Liquid Fund", taxClass="debt", codeOverride="119081"),
    dict(code="120517", cat="Liquid & Arbitrage", isIndex=False, ter=0.19, aumCr=48000, mgrYrs=8.5, style="Liquid Fund", taxClass="debt"),
    dict(code="119771", cat="Liquid & Arbitrage", isIndex=False, ter=0.43, aumCr=52000, mgrYrs=9.0, style="Equity-Taxed Arbitrage", taxClass="equity"),
    dict(code="120476", cat="Liquid & Arbitrage", isIndex=False, ter=0.38, aumCr=24000, mgrYrs=8.0, style="Equity-Taxed Arbitrage", taxClass="equity"),
]


def fetch_json(url: str, retries: int = 3) -> dict:
    req = urllib.request.Request(url, headers={"User-Agent": "FundScopeIndia/1.0"})
    for attempt in range(retries):
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except (urllib.error.URLError, TimeoutError) as exc:
            if attempt == retries - 1:
                raise
            time.sleep(1.5 * (attempt + 1))
    raise RuntimeError(f"Failed fetching {url}")


def build_monthly_grid(start_ym: str, end_ym: str) -> list[str]:
    sy, sm = int(start_ym[:4]), int(start_ym[5:7])
    ey, em = int(end_ym[:4]), int(end_ym[5:7])
    out = []
    y, m = sy, sm
    while (y, m) <= (ey, em):
        out.append(f"{y:04d}-{m:02d}-01")
        m += 1
        if m > 12:
            m = 1
            y += 1
    return out


def parse_mfapi_monthly(payload: dict) -> dict[str, float]:
    """Extract month-end (latest available day in each YYYY-MM) NAV map."""
    monthly: dict[str, tuple[str, float]] = {}
    for row in payload.get("data", []):
        dt_str = row.get("date", "")
        nav_str = row.get("nav", "")
        try:
            nav = float(nav_str)
            if nav <= 0:
                continue
            dt = datetime.strptime(dt_str, "%d-%m-%Y").strftime("%Y-%m-%d")
        except ValueError:
            continue
        ym = dt[:7]
        if ym not in monthly or dt > monthly[ym][0]:
            monthly[ym] = (dt, nav)
    return {ym: v[1] for ym, v in monthly.items()}


def main() -> int:
    # Load existing categories metadata as template
    with open(OUT_PATH, "r", encoding="utf-8") as fp:
        existing = json.load(fp)
    categories = existing["categories"]

    today = date.today()
    end_ym = f"{today.year:04d}-{today.month:02d}"
    dates = build_monthly_grid("2013-01", end_ym)

    fetched_funds = []
    for item in AMFI_CATALOG:
        code = item.get("codeOverride", item["code"])
        url = f"https://api.mfapi.in/mf/{code}"
        print(f"Fetching AMFI #{code} ({item['cat']})...", flush=True)
        try:
            raw = fetch_json(url)
        except Exception as exc:
            print(f"  [WARN] Skipped #{code}: {exc}", file=sys.stderr)
            continue

        meta = raw.get("meta", {})
        monthly_map = parse_mfapi_monthly(raw)
        if len(monthly_map) < 12:
            print(f"  [WARN] Skipped #{code}: only {len(monthly_map)} monthly points", file=sys.stderr)
            continue

        navs = [round(monthly_map[d[:7]], 4) if d[:7] in monthly_map else None for d in dates]
        valid_indices = [i for i, v in enumerate(navs) if v is not None]
        first_i, last_i = valid_indices[0], valid_indices[-1]
        is_dead = last_i < len(dates) - 3

        fetched_funds.append({
            "code": str(code),
            "name": meta.get("scheme_name", f"AMFI Scheme #{code}"),
            "amc": meta.get("fund_house", "Indian AMC"),
            "category": item["cat"],
            "plan": "Direct - Growth",
            "isIndex": item["isIndex"],
            "status": "merged" if is_dead else "active",
            "statusNote": f"Last AMFI NAV recorded on {dates[last_i]}" if is_dead else "",
            "launchDate": dates[first_i],
            "endDate": dates[last_i] if is_dead else None,
            "ter": item["ter"],
            "aumCr": item["aumCr"],
            "managerTenureYrs": item["mgrYrs"],
            "style": item["style"],
            "taxClass": item["taxClass"],
            "stressTestDays50Pct": None,
            "navs": navs,
        })
        time.sleep(0.25)

    if len(fetched_funds) < 10:
        print("Too few schemes fetched — aborting without overwriting existing dataset.", file=sys.stderr)
        return 1

    # Build category benchmark series from the earliest available Direct Index fund (or category equal-weight proxy)
    benchmarks = {}
    for cat in categories:
        bid = cat["benchmarkId"]
        cat_funds = [f for f in fetched_funds if f["category"] == cat["id"]]
        idx_funds = [f for f in cat_funds if f["isIndex"]]
        proxy_series = [100.0]
        for i in range(1, len(dates)):
            rets = []
            # Prefer index fund returns when available, else equal-weight active average
            source = idx_funds if any(f["navs"][i] and f["navs"][i - 1] for f in idx_funds) else cat_funds
            for f in source:
                if f["navs"][i] and f["navs"][i - 1]:
                    rets.append(f["navs"][i] / f["navs"][i - 1] - 1.0)
            avg_r = sum(rets) / len(rets) if rets else 0.0
            proxy_series.append(round(proxy_series[-1] * (1.0 + avg_r), 4))
        benchmarks[bid] = {
            "id": bid,
            "name": existing["benchmarks"][bid]["name"] + " (Live Proxy)",
            "category": cat["id"],
            "navs": proxy_series,
        }

    out = {
        "meta": {
            "version": "1.0",
            "mode": "live_amfi",
            "modeLabel": "Live AMFI Historical NAV Dataset (Direct - Growth)",
            "sourceNote": "Synced automatically from official AMFI NAV records via api.mfapi.in.",
            "generatedAt": str(today),
            "frequency": "monthly",
            "startDate": dates[0],
            "endDate": dates[-1],
            "riskFreeRatePct": 6.5,
            "schemeCount": len(fetched_funds),
            "activeCount": sum(1 for x in fetched_funds if x["status"] == "active"),
            "deadCount": sum(1 for x in fetched_funds if x["status"] != "active"),
        },
        "dates": dates,
        "categories": categories,
        "benchmarks": benchmarks,
        "funds": fetched_funds,
    }

    with open(OUT_PATH, "w", encoding="utf-8") as fp:
        json.dump(out, fp, separators=(",", ":"))
    print(f"Synced {len(fetched_funds)} live AMFI schemes -> {OUT_PATH}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
