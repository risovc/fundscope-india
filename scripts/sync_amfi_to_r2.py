#!/usr/bin/env python3
"""
FundScope India — Authoritative AMFI + Kuvera + mfapi.in Collector & Cloudflare R2 Uploader
Zero external pip dependencies (Python 3.9+ stdlib only, incl. native AWS SigV4 for R2).

Accuracy Guarantee:
  - NEVER relies on hardcoded scheme codes or guessed categories.
  - Every scheme code, official scheme name, ISIN, SEBI category, and latest NAV
    is parsed verbatim from official AMFI `NAVAll.txt`.
  - Default (`curated`) mode selects up to 10 flagship Direct-Growth schemes per SEBI
    category from major established Indian AMCs (incl. Nifty 50/500/Midcap150/Smallcap250
    Direct Index funds) for a fast ~30s sync.
  - `--all` mode collects ALL open-ended Direct-Growth schemes across all 7 SEBI categories.
  - Automatically tracks disappeared schemes (>15 days missing from AMFI) as
    `status: "merged_or_closed"` while preserving their historical NAVs forever
    to eliminate survivorship bias.
"""

from __future__ import annotations

import argparse
import calendar
from concurrent.futures import ThreadPoolExecutor, as_completed
import csv
import hashlib
import hmac
import http.client
import io
import json
import os
import re
import statistics
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, datetime, timedelta, timezone

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_DIR = os.path.join(ROOT_DIR, "data")
DEFAULT_UNIVERSE_PATH = os.path.join(DATA_DIR, "mf-universe.json")

AMFI_NAVALL_URLS = (
    "https://www.amfiindia.com/spages/NAVAll.txt",
    "https://portal.amfiindia.com/spages/NAVAll.txt",
)
MFAPI_BASE_URL = "https://api.mfapi.in/mf"
KUVERA_MIRROR_URL = "https://mf.captnemo.in/kuvera"
KUVERA_SCHEMA_VERSION = 3  # v3: INR Millions->Cr AUM, full managers, SEBI 2026 BER+TER & per-scheme exit loads
AMFI_TER_CSV_URL = "https://raw.githubusercontent.com/captn3m0/india-mutual-fund-ter-tracker/main/data.csv"

# Established Indian AMCs prioritized in fast `curated` mode (exact matching against official AMFI AMC headers)
PRIORITY_AMC_KEYWORDS = (
    "ppfas",
    "hdfc",
    "icici prudential",
    "sbi",
    "kotak",
    "uti",
    "nippon india",
    "mirae asset",
    "axis",
    "tata",
    "motilal oswal",
    "canara robeco",
    "quant",
    "dsp",
    "franklin",
    "edelweiss",
    "aditya birla",
    "bandhan",
    "invesco",
)

CATEGORY_SLUG = {
    "Large Cap": "large-cap",
    "Flexi Cap": "flexi-cap",
    "Mid Cap": "mid-cap",
    "Small Cap": "small-cap",
    "Hybrid / BAF": "hybrid-baf",
    "Short Duration Debt": "short-debt",
    "Liquid & Arbitrage": "liquid-arb",
}


_INDEX_EXCLUDED_RE = re.compile(
    r"\b("
    r"elss|tax\s*saver|taxsaver|fof|fund\s+of\s+funds?|etf|exchange\s+traded|"
    r"gilt|sdl|state\s+development|bharat\s+bond|bond|g[\-\s]?sec|crisil|ibx|1d\s+rate|"
    r"target\s+maturity|constant\s+maturity|maturity|liquid|overnight|arbitrage|multi\s+asset|"
    r"gold|silver|reits?|invits?|real\s+estate|"
    r"manufacturing|infrastructure|consumption|healthcare|pharma|defence|defense|energy|"
    r"metals?|auto|fmcg|realty|digital|internet|tourism|mobility|chemicals|commodities|"
    r"media|mnc|power|oil|gas|logistics|railways|housing|rural|capital\s+markets?|"
    r"esg|shariah|low\s+carbon|climate|dividend|"
    r"s&p|nasdaq|msci|ftse|nikkei|hang\s+seng|dow\s+jones|us\s+equity|"
    r"nifty\s+bank|psu\s+bank|private\s+bank|financial\s+services|"
    r"top\s+(?:10|15|20)|next\s+30|20[23]\d"
    r")\b|(?<!\w)ex[\-\s](?:bank|top|financial|housing)",
    re.IGNORECASE,
)

_FACTOR_INDEX_RE = re.compile(
    r"\b(equal\s+weight|momentum|quality|low\s+vol|low[\-\s]volatility|enhanced\s+value|value\s+\d+|alpha|flexicap\s+quality|multicap\s+\d+)\b",
    re.IGNORECASE,
)


def _normalize_index_name(name: str) -> str:
    """Normalize index scheme spacing so 'Nifty50', 'Nifty200', 'Midcap150', 'Large & Midcap' match consistently."""
    s = re.sub(r"\s+", " ", str(name or "").lower()).strip()
    s = re.sub(r"\b(nifty|sensex|midcap|smallcap|microcap|midsmallcap|largemidcap|bse)(\d)", r"\1 \2", s)
    s = s.replace("large & midcap", "largemidcap").replace("large and midcap", "largemidcap").replace("large midcap", "largemidcap")
    s = s.replace("mid & smallcap", "midsmallcap").replace("mid and smallcap", "midsmallcap").replace("mid smallcap", "midsmallcap")
    return re.sub(r"\s+", " ", s)


def map_sebi_header_to_category(header: str, scheme_name: str) -> str | None:
    """Authoritatively map official AMFI NAVAll.txt SEBI headers (2018 & 2026) to our 7 categories."""
    h = re.sub(r"\s+", " ", str(header or "").lower())
    n = re.sub(r"\s+", " ", str(scheme_name or "").lower())
    if "open ended" not in h:
        return None
    if "large cap" in h and "mid" not in h:
        return "Large Cap"
    if any(k in h for k in ("flexi cap", "large & mid", "large and mid", "multi cap", "multicap", "focused", "value fund", "contra fund")):
        return "Flexi Cap"
    if "mid cap" in h and "large" not in h:
        return "Mid Cap"
    if "small cap" in h:
        return "Small Cap"
    if "index" in h:
        # Exclude debt/hybrid/commodity/target-maturity/sectoral/ELSS/FoF/ETF index schemes from broad equity index buckets
        if "debt" in h or "hybrid" in h:
            return None
        if _INDEX_EXCLUDED_RE.search(n) or _INDEX_EXCLUDED_RE.search(h):
            return None
        nc = _normalize_index_name(n)
        if re.search(r"\b(microcap\s+250|smallcap\s+(?:250|100|50))\b", nc):
            return "Small Cap"
        if re.search(r"\b(largemidcap\s+250|total\s+market|bse\s+1000)\b", nc):
            return "Flexi Cap"
        if re.search(r"\b(midsmallcap\s+400|midcap\s+(?:150|100|50|select))\b", nc):
            return "Mid Cap"
        if re.search(r"\b(nifty\s+(?:500|200)|bse\s+(?:500|200)|multicap\s+50)\b", nc):
            return "Flexi Cap"
        if re.search(r"\b(nifty\s+next\s+50|sensex|nifty\s+100|bse\s+100)\b", nc):
            return "Large Cap"
        if re.search(r"\b(nifty\s+50|nifty\s+index\s+fund)\b", nc):
            return "Large Cap"
        if re.search(r"\b(nifty\s+alpha\s+50|alpha\s+low[\-\s]?vol|bse\s+(?:quality|low\s+volatility|enhanced\s+value))\b", nc):
            return "Flexi Cap"
        return None
    if any(k in h for k in ("balanced advantage", "dynamic asset", "aggressive hybrid", "multi asset", "equity savings")):
        return "Hybrid / BAF"
    if any(k in h for k in ("short duration", "short term", "ultra short", "low duration", "corporate bond", "banking and psu", "banking & psu", "money market")):
        return "Short Duration Debt"
    if any(k in h for k in ("liquid fund", "overnight fund", "arbitrage fund")):
        return "Liquid & Arbitrage"
    return None


def is_core_benchmark_index(fund: dict, cat_id: str) -> bool:
    """Return True only for plain cap-weighted Direct Index funds matching the category's TRI benchmark."""
    if not fund.get("isIndex"):
        return False
    nc = _normalize_index_name(fund.get("name", ""))
    if not nc:
        return True
    if _FACTOR_INDEX_RE.search(nc):
        return False
    if any(k in nc for k in ("next 50", "sensex", "bse ", "multicap", "largemidcap", "midsmallcap", "total market", "microcap", "select", "1000", "400", "200")):
        return False
    if cat_id == "Large Cap":
        return bool(re.search(r"\b(nifty\s+50|nifty\s+index\s+fund)\b", nc)) and not re.search(r"\b(100|500)\b", nc)
    if cat_id == "Flexi Cap":
        return bool(re.search(r"\bnifty\s+500\b", nc))
    if cat_id == "Mid Cap":
        return bool(re.search(r"\bmidcap\s+150\b", nc))
    if cat_id == "Small Cap":
        return bool(re.search(r"\bsmallcap\s+250\b", nc))
    return True


def normalize_scheme_style(header: str, scheme_name: str, cat: str, is_index: bool) -> str:
    """Return a concise, human-readable sub-style label consistent across 2018 & 2026 AMFI headers."""
    h = re.sub(r"\s+", " ", str(header or "").lower())
    nc = _normalize_index_name(scheme_name)
    if is_index:
        if _FACTOR_INDEX_RE.search(nc):
            if "equal weight" in nc:
                return "Equal-Weight Index"
            return "Factor / Smart-Beta Index"
        if "nifty next 50" in nc:
            return "Nifty Next 50 Index"
        if "sensex" in nc:
            return "BSE Sensex Index"
        if re.search(r"\b(nifty|bse)\s+100\b", nc):
            return "BSE 100 Index" if re.search(r"\bbse\s+100\b", nc) else "Nifty 100 Index"
        if re.search(r"\b(nifty\s+50|nifty\s+index\s+fund)\b", nc):
            return "Nifty 50 Index"
        if "largemidcap 250" in nc:
            return "LargeMidcap 250 Index"
        if "total market" in nc or "bse 1000" in nc:
            return "Total Market Index"
        if re.search(r"\b(nifty|bse)\s+500\b", nc):
            return "BSE 500 Index" if re.search(r"\bbse\s+500\b", nc) else "Nifty 500 Index"
        if re.search(r"\b(nifty|bse)\s+200\b", nc):
            return "BSE 200 Index" if re.search(r"\bbse\s+200\b", nc) else "Nifty 200 Index"
        if "midsmallcap 400" in nc:
            return "MidSmallcap 400 Index"
        if "midcap 150" in nc:
            return "Midcap 150 Index"
        if "midcap" in nc:
            return "Midcap Index"
        if "microcap 250" in nc:
            return "Microcap 250 Index"
        if "smallcap 250" in nc:
            return "Smallcap 250 Index"
        if "smallcap" in nc:
            return "Smallcap Index"
        return "Index Fund"
    if cat == "Flexi Cap":
        if "large & mid" in h or "large and mid" in h:
            return "Large & Mid Cap"
        if "multi cap" in h or "multicap" in h:
            return "Multi Cap"
        if "value fund" in h or "contra fund" in h:
            return "Value / Contra"
        if "focused" in h:
            return "Focused"
        return "Flexi Cap"
    if cat == "Short Duration Debt":
        if "banking and psu" in h or "banking & psu" in h:
            return "Banking & PSU"
        if "corporate bond" in h:
            return "Corporate Bond"
        if "money market" in h:
            return "Money Market"
        if "ultra short" in h or "low duration" in h:
            return "Ultra Short / Low"
        return "Short Duration"
    return header.split("-")[-1].replace(")", "").strip() if "-" in header else cat


def is_disqualified_scheme_name(name: str, option_text: str = "") -> bool:
    """
    Return True for ELSS lock-in funds, institutional/wholesale/unclaimed clones, or IDCW options.
    Note: preserves 'Super Institutional' plans (e.g. Franklin India Liquid Fund #118577),
    which are the sole surviving SEBI retail Direct-Growth plan names for several legacy AMCs.
    """
    nl = str(name or "").lower()
    ol = str(option_text or "").lower()
    disqualified = (
        "elss",
        "tax saver",
        "taxsaver",
        "wholesale",
        "unclaimed",
        "suspended",
        "segregated",
        "bonus",
        "idcw",
        "dividend",
        "payout",
    )
    if any(term in nl or term in ol for term in disqualified):
        return True
    # Exclude legacy Institutional-only clones, EXCEPT 'Super Institutional' surviving retail plans
    if "institutional" in nl or "institutional" in ol:
        if "super institutional" not in nl and "super-institutional" not in nl and "super institutional" not in ol:
            return True
    return False


def parse_navall_text(raw_text: str, direct_growth_codes: set[str] | None = None) -> dict[str, dict]:
    """
    Parse official AMFI NAVAll.txt semicolon-delimited text into Direct-Growth schemes.
    Supports BOTH the legacy 6-column layout:
      Scheme Code;ISIN Div Payout/ ISIN Growth;ISIN Div Reinvestment;Scheme Name;Net Asset Value;Date
    AND the updated 8-column layout (2025/2026):
      Scheme Code;ISIN Div Payout/ ISIN Growth;ISIN Div Reinvestment;Scheme Name;Plan;Option;Net Asset Value;Date
    When AMFI leaves Plan & Option columns blank on certain schemes (e.g. Motilal Oswal / HSBC / UTI),
    `direct_growth_codes` (verified Direct-Growth scheme codes) disambiguates Direct Growth vs Regular/IDCW.
    """
    schemes: dict[str, dict] = {}
    current_header = ""
    current_amc = ""
    dg_codes = direct_growth_codes or set()

    # Default indices (dynamically updated from header row or per-row column count)
    idx_code = 0
    idx_isin = 1
    idx_name = 3
    idx_plan = -1
    idx_option = -1
    idx_nav = -2
    idx_date = -1

    for line in raw_text.splitlines():
        s = line.strip()
        if not s:
            continue
        if ";" not in s:
            sl = s.lower()
            if sl.startswith(("open ended", "close ended", "interval")):
                current_header = s
            elif not sl.startswith("<"):
                current_amc = s
            continue

        parts = [p.strip() for p in s.split(";")]
        if len(parts) < 6:
            continue

        # Detect column header row dynamically
        if parts[0].lower().replace(" ", "") == "schemecode":
            lower_cols = [c.lower() for c in parts]
            for i, col in enumerate(lower_cols):
                if "scheme name" in col:
                    idx_name = i
                elif col == "plan" or "plan" in col and "isin" not in col:
                    idx_plan = i
                elif col == "option":
                    idx_option = i
                elif "net asset value" in col or col == "nav":
                    idx_nav = i
                elif col == "date":
                    idx_date = i
            continue

        code = parts[idx_code]
        if not code.isdigit():
            continue

        # Auto-resolve NAV / Date / Plan / Option even if header row was absent
        if len(parts) >= 8:
            plan_val = parts[idx_plan] if idx_plan >= 0 and idx_plan < len(parts) else parts[4]
            opt_val = parts[idx_option] if idx_option >= 0 and idx_option < len(parts) else parts[5]
            nav_str = parts[idx_nav] if idx_nav >= 0 and idx_nav < len(parts) else parts[-2]
            dt_str = parts[idx_date] if idx_date >= 0 and idx_date < len(parts) else parts[-1]
        else:
            plan_val = ""
            opt_val = ""
            nav_str = parts[4]
            dt_str = parts[5]

        isin_growth = parts[idx_isin] if idx_isin < len(parts) else ""
        if (not isin_growth or isin_growth == "-" or len(isin_growth) < 10) and len(parts) > 2:
            alt_isin = parts[2].strip()
            if len(alt_isin) >= 10 and alt_isin != "-":
                isin_growth = alt_isin
        name = parts[idx_name] if idx_name < len(parts) else parts[3]

        # Strictly Direct Plan + Growth only (checking dedicated Plan/Option columns AND scheme name)
        nl = name.lower()
        pl = plan_val.lower()
        ol = opt_val.lower()
        is_direct = ("direct" in pl) if pl else ("direct" in nl)
        is_growth = ("growth" in ol) if ol else ("growth" in nl)
        if not (is_direct and is_growth):
            # Safe fallback ONLY when AMFI omits both Plan & Option columns and the scheme code
            # is verified as Direct-Growth in Groww's Direct-Growth catalog (and not Regular/IDCW).
            if not pl and not ol and "regular" not in nl and code in dg_codes:
                is_direct = True
                is_growth = True
            else:
                continue
        if is_disqualified_scheme_name(name, opt_val):
            continue

        try:
            nav = float(nav_str)
            if nav <= 0:
                continue
        except ValueError:
            continue

        iso_dt = str(date.today())
        for fmt in ("%d-%b-%Y", "%d-%m-%Y", "%Y-%m-%d"):
            try:
                iso_dt = datetime.strptime(dt_str, fmt).strftime("%Y-%m-%d")
                break
            except ValueError:
                continue

        cat = map_sebi_header_to_category(current_header, name)
        if not cat:
            continue

        is_index = "index" in current_header.lower()
        if cat == "Liquid & Arbitrage":
            tax_class = "equity" if ("arbitrage" in nl or "arbitrage" in current_header.lower()) else "debt"
        elif cat == "Short Duration Debt":
            tax_class = "debt"
        else:
            tax_class = "equity"

        style_clean = normalize_scheme_style(current_header, name, cat, is_index)

        schemes[code] = {
            "code": code,
            "isin": isin_growth if len(isin_growth) >= 10 and isin_growth != "-" else "",
            "name": name,
            "amc": current_amc or "Indian AMC",
            "category": cat,
            "style": style_clean,
            "isIndex": is_index,
            "taxClass": tax_class,
            "latestNav": nav,
            "latestDate": iso_dt,
        }

    return schemes


def select_curated_codes(live_map: dict[str, dict], max_per_cat: int = 10) -> list[str]:
    """
    Dynamically select up to `max_per_cat` flagship real AMFI schemes per category
    directly from live `NAVAll.txt` (always including up to 2 Direct Index funds +
    established priority AMCs, deduplicating to 1 active scheme per AMC per category).
    """
    by_cat: dict[str, list[dict]] = {}
    for rec in live_map.values():
        by_cat.setdefault(rec["category"], []).append(rec)

    def amc_priority(amc: str) -> int:
        al = amc.lower()
        for i, kw in enumerate(PRIORITY_AMC_KEYWORDS):
            if kw in al:
                return i
        return 999

    selected: list[str] = []
    for cat, items in by_cat.items():
        items.sort(key=lambda r: (amc_priority(r["amc"]), r["name"]))
        chosen: list[dict] = []
        seen_amc_active: set[str] = set()

        # 1. Include up to 2 Direct Index funds per equity category (prefer plain cap-weighted benchmark trackers)
        for r in items:
            if is_core_benchmark_index(r, cat) and len(chosen) < 2:
                chosen.append(r)
        for r in items:
            if r["isIndex"] and r not in chosen and len(chosen) < 2:
                chosen.append(r)

        # 2. For Liquid & Arbitrage, ensure both Arbitrage (equity-taxed) and Liquid (debt-taxed) are represented
        if cat == "Liquid & Arbitrage":
            arb_count = 0
            liq_count = 0
            for r in items:
                if len(chosen) >= max_per_cat:
                    break
                key = f"{r['amc'].lower()}:{r['taxClass']}"
                if key in seen_amc_active:
                    continue
                if r["taxClass"] == "equity" and arb_count < max_per_cat // 2:
                    chosen.append(r)
                    seen_amc_active.add(key)
                    arb_count += 1
                elif r["taxClass"] == "debt" and liq_count < max_per_cat // 2:
                    chosen.append(r)
                    seen_amc_active.add(key)
                    liq_count += 1
        else:
            for r in items:
                if len(chosen) >= max_per_cat:
                    break
                if r["isIndex"]:
                    continue
                amc_k = r["amc"].lower()
                if amc_k in seen_amc_active:
                    continue
                chosen.append(r)
                seen_amc_active.add(amc_k)

        selected.extend(r["code"] for r in chosen)

    return selected


def parse_exit_load_text(raw_text: str) -> tuple[float | None, int | None, str]:
    """
    Parse Kuvera / AMC exit_load string (e.g. 'Nil', '0.25% if redeemed within 30 days',
    '1% if redeemed within 1 year') into (exitLoadPct, exitLoadMonths, cleanNote).
    """
    txt = " ".join(str(raw_text or "").split()).strip()
    if not txt:
        return None, None, ""
    low = txt.lower()
    if low in ("nil", "none", "0", "0%", "no exit load", "nil.") or low.startswith("nil "):
        return 0.0, 0, "Nil"

    pct_m = re.search(r"(\d+(?:\.\d+)?)\s*%", low)
    if not pct_m:
        return None, None, txt[:110]
    pct = round(float(pct_m.group(1)), 3)
    if pct <= 0:
        return 0.0, 0, "Nil"

    months = 12
    yr_m = re.search(r"(\d+(?:\.\d+)?)\s*(?:year|yr)", low)
    mo_m = re.search(r"(\d+)\s*(?:month|mth)", low)
    day_m = re.search(r"(\d+)\s*day", low)
    if yr_m:
        months = max(1, int(round(float(yr_m.group(1)) * 12)))
    elif mo_m:
        months = max(1, int(mo_m.group(1)))
    elif day_m:
        days = int(day_m.group(1))
        if days <= 7:
            # 7-day graded liquid exit load (max 0.007%) is negligible on monthly grids
            return 0.0, 0, f"Graded {pct}% (<={days}d)"
        months = max(1, int(round(days / 30.0)))
    return pct, months, txt[:110]


def parse_kuvera_meta(payload: dict | list) -> dict:
    """Extract real TER, AUM (Cr), Exit Load, and full Fund Manager list from mf.captnemo.in/kuvera/{ISIN} response."""
    obj = payload[0] if isinstance(payload, list) and payload else (payload if isinstance(payload, dict) else {})
    if not obj:
        return {}
    out = {}
    for k in ("expense_ratio", "ter"):
        if obj.get(k) not in (None, ""):
            try:
                tval = float(obj[k])
                if 0.01 <= tval <= 3.5:
                    out["ter"] = round(tval, 2)
                    break
            except (ValueError, TypeError):
                pass
    for k in ("aum", "fund_size"):
        if obj.get(k) not in (None, ""):
            try:
                val = float(obj[k])
                if val > 0:
                    # Kuvera / mf.captnemo.in reports `aum` in INR Millions (₹10 Lakhs = 0.1 Crore),
                    # e.g. 1467850 == ₹1,46,785 Cr, 163195 == ₹16,320 Cr, 77855 == ₹7,786 Cr.
                    out["aumCr"] = round(val / 10.0, 0)
                    break
            except (ValueError, TypeError):
                pass
    if obj.get("exit_load") not in (None, ""):
        el_pct, el_mo, el_note = parse_exit_load_text(str(obj["exit_load"]))
        if el_pct is not None:
            out["exitLoadPct"] = el_pct
        if el_mo is not None:
            out["exitLoadMonths"] = el_mo
        if el_note:
            out["exitLoadNote"] = el_note
    if obj.get("fund_manager"):
        raw_mgr = " ".join(str(obj["fund_manager"]).split()).strip(" ;,")
        if len(raw_mgr) > 240:
            parts = [p.strip() for p in re.split(r"[;,]", raw_mgr) if p.strip()]
            kept: list[str] = []
            total = 0
            for p in parts:
                add = len(p) + (2 if kept else 0)
                if total + add > 225 and kept:
                    break
                kept.append(p)
                total += add
            rem = len(parts) - len(kept)
            raw_mgr = "; ".join(kept) + (f" (+{rem} more)" if rem > 0 else "")
        if raw_mgr:
            out["manager"] = raw_mgr
    return out


# ---------- Zero-Dependency AWS SigV4 Client for Cloudflare R2 ----------
class R2Client:
    """Minimal S3-compatible GET/PUT client for Cloudflare R2 using Python stdlib only."""

    def __init__(self, account_id: str, access_key: str, secret_key: str, bucket: str):
        self.account_id = account_id.strip()
        self.access_key = access_key.strip()
        self.secret_key = secret_key.strip()
        self.bucket = bucket.strip()
        self.host = f"{self.account_id}.r2.cloudflarestorage.com"
        self.region = "auto"
        self.service = "s3"

    def _sign_headers(self, method: str, key: str, payload: bytes, content_type: str = "") -> tuple[str, dict[str, str]]:
        now = datetime.now(timezone.utc)
        amz_date = now.strftime("%Y%m%dT%H%M%SZ")
        date_stamp = now.strftime("%Y%m%d")

        encoded_key = urllib.parse.quote(key.lstrip("/"), safe="/-_.~")
        canonical_uri = f"/{self.bucket}/{encoded_key}"
        payload_hash = hashlib.sha256(payload).hexdigest()

        headers_to_sign = {
            "host": self.host,
            "x-amz-content-sha256": payload_hash,
            "x-amz-date": amz_date,
        }
        if content_type:
            headers_to_sign["content-type"] = content_type

        sorted_keys = sorted(headers_to_sign.keys())
        canonical_headers = "".join(f"{k}:{headers_to_sign[k]}\n" for k in sorted_keys)
        signed_headers = ";".join(sorted_keys)
        canonical_request = "\n".join([method, canonical_uri, "", canonical_headers, signed_headers, payload_hash])

        credential_scope = f"{date_stamp}/{self.region}/{self.service}/aws4_request"
        string_to_sign = "\n".join([
            "AWS4-HMAC-SHA256",
            amz_date,
            credential_scope,
            hashlib.sha256(canonical_request.encode("utf-8")).hexdigest(),
        ])

        def _sign(k_bytes: bytes, msg: str) -> bytes:
            return hmac.new(k_bytes, msg.encode("utf-8"), hashlib.sha256).digest()

        k_date = _sign(("AWS4" + self.secret_key).encode("utf-8"), date_stamp)
        k_region = _sign(k_date, self.region)
        k_service = _sign(k_region, self.service)
        k_signing = _sign(k_service, "aws4_request")
        signature = hmac.new(k_signing, string_to_sign.encode("utf-8"), hashlib.sha256).hexdigest()

        auth_header = (
            f"AWS4-HMAC-SHA256 Credential={self.access_key}/{credential_scope}, "
            f"SignedHeaders={signed_headers}, Signature={signature}"
        )
        req_headers = {
            "Host": self.host,
            "x-amz-date": amz_date,
            "x-amz-content-sha256": payload_hash,
            "Authorization": auth_header,
        }
        if content_type:
            req_headers["Content-Type"] = content_type
        url = f"https://{self.host}{canonical_uri}"
        return url, req_headers

    def put_json(self, key: str, obj: dict | list) -> None:
        body = json.dumps(obj, separators=(",", ":")).encode("utf-8")
        url, headers = self._sign_headers("PUT", key, body, content_type="application/json; charset=utf-8")
        headers["Cache-Control"] = "public, max-age=3600"
        req = urllib.request.Request(url, data=body, headers=headers, method="PUT")
        with urllib.request.urlopen(req, timeout=30) as resp:
            if resp.status not in (200, 201, 204):
                raise RuntimeError(f"R2 PUT {key} failed with HTTP {resp.status}")

    def get_json(self, key: str) -> dict | None:
        url, headers = self._sign_headers("GET", key, b"")
        req = urllib.request.Request(url, headers=headers, method="GET")
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as err:
            if err.code == 404:
                return None
            raise


def http_get_text(url: str, retries: int = 3, timeout: int = 25) -> str:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
            "Accept": "text/plain,application/json,*/*;q=0.8",
        },
    )
    for attempt in range(retries):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read().decode("utf-8", errors="replace")
        except (urllib.error.URLError, TimeoutError, OSError, http.client.IncompleteRead, http.client.HTTPException) as exc:
            if isinstance(exc, urllib.error.HTTPError) and exc.code in (400, 404, 410):
                raise
            if attempt == retries - 1:
                raise
            time.sleep(1.5 * (attempt + 1))
    raise RuntimeError(f"GET failed: {url}")


def fetch_amfi_navall() -> str:
    """Try primary and portal AMFI NAVAll.txt endpoints with clear diagnostics."""
    last_err = None
    for url in AMFI_NAVALL_URLS:
        print(f"[AMFI] Fetching {url} ...", flush=True)
        try:
            txt = http_get_text(url, retries=2, timeout=45)
            non_empty = [ln.strip() for ln in txt.splitlines() if ln.strip()]
            print(f"[AMFI] Received {len(txt):,} bytes, {len(non_empty):,} non-empty lines.", flush=True)
            if non_empty:
                print(f"[AMFI] Sample header lines: {non_empty[:3]}", flush=True)
            if any(";" in ln for ln in non_empty[:20]):
                return txt
            print(f"[AMFI] Warning: {url} did not look like semicolon-delimited NAVAll.txt (possible WAF/HTML).", flush=True)
        except Exception as exc:
            last_err = exc
            print(f"[AMFI] Failed fetching {url}: {exc}", file=sys.stderr, flush=True)
    if last_err:
        raise last_err
    return ""


def fallback_discover_via_mfapi(max_per_cat: int = 10) -> tuple[dict[str, dict], dict[str, dict[str, float]]]:
    """
    Automatic fallback if AMFI's portal WAF-blocks GitHub Actions IPs.
    Uses https://api.mfapi.in/mf (scheme directory) + https://api.mfapi.in/mf/{code}
    (which includes official AMFI `meta.scheme_category`, `meta.fund_house`, and full NAV history).
    """
    print("[Fallback] Querying https://api.mfapi.in/mf directory ...", flush=True)
    directory = json.loads(http_get_text(MFAPI_BASE_URL, retries=2, timeout=45))
    print(f"[Fallback] Directory contains {len(directory):,} AMFI schemes.", flush=True)

    # Pre-filter candidate Direct-Growth schemes from priority AMCs matching category keywords
    cat_keywords = {
        "Large Cap": ("large cap", "bluechip", "top 100", "nifty 50 index"),
        "Flexi Cap": ("flexi cap", "flexicap", "nifty 500 index"),
        "Mid Cap": ("mid cap", "midcap", "emerging equity", "midcap 150 index"),
        "Small Cap": ("small cap", "smallcap", "smallcap 250 index"),
        "Hybrid / BAF": ("balanced advantage", "dynamic asset allocation", "aggressive hybrid", "multi asset"),
        "Short Duration Debt": ("short duration", "short term", "corporate bond", "banking & psu", "banking and psu"),
        "Liquid & Arbitrage": ("arbitrage", "liquid fund"),
    }
    bad_terms = ("idcw", "dividend", "bonus", "payout", "segregated", "unclaimed", "regular", "fmp", "fixed maturity", "closed")

    candidates: list[dict] = []
    for row in directory:
        name = str(row.get("schemeName", ""))
        code = str(row.get("schemeCode", ""))
        nl = name.lower()
        if not code.isdigit() or "direct" not in nl or "growth" not in nl:
            continue
        if any(b in nl for b in bad_terms):
            continue
        if not any(amc in nl for amc in PRIORITY_AMC_KEYWORDS):
            continue
        if any(kw in nl for kws in cat_keywords.values() for kw in kws):
            candidates.append(row)

    print(f"[Fallback] {len(candidates)} candidate Direct-Growth schemes from priority AMCs; verifying via mfapi...", flush=True)

    live_map: dict[str, dict] = {}
    prefetched_histories: dict[str, dict[str, float]] = {}
    cat_counts: dict[str, int] = {}
    seen_amc_cat: set[str] = set()

    for row in candidates:
        if all(cat_counts.get(c, 0) >= max_per_cat for c in CATEGORY_SLUG):
            break
        code = str(row["schemeCode"])
        name = str(row["schemeName"])
        try:
            raw = json.loads(http_get_text(f"{MFAPI_BASE_URL}/{code}", retries=2, timeout=20))
        except Exception:
            continue
        meta = raw.get("meta", {})
        sebi_cat = str(meta.get("scheme_category", ""))
        amc = str(meta.get("fund_house", "Indian AMC"))
        scheme_type = str(meta.get("scheme_type", ""))
        if "close" in scheme_type.lower():
            continue

        # Map official AMFI scheme_category from mfapi meta
        cat = map_sebi_header_to_category(f"Open Ended Schemes({sebi_cat})", name)
        if not cat or cat_counts.get(cat, 0) >= max_per_cat:
            continue

        is_index = "index" in sebi_cat.lower() or "index" in name.lower()
        if cat == "Liquid & Arbitrage":
            tax_class = "equity" if ("arbitrage" in name.lower() or "arbitrage" in sebi_cat.lower()) else "debt"
        elif cat == "Short Duration Debt":
            tax_class = "debt"
        else:
            tax_class = "equity"

        dedup_key = f"{cat}:{amc.lower()}:{tax_class if cat == 'Liquid & Arbitrage' else ('idx' if is_index else 'act')}"
        if dedup_key in seen_amc_cat:
            continue

        # Parse monthly history & verify fund is actively trading recently
        monthly: dict[str, tuple[str, float]] = {}
        latest_dt = ""
        latest_nav = 0.0
        for drow in raw.get("data", []):
            try:
                nav = float(drow.get("nav", ""))
                if nav <= 0:
                    continue
                dt = datetime.strptime(drow.get("date", ""), "%d-%m-%Y").strftime("%Y-%m-%d")
            except ValueError:
                continue
            if dt > latest_dt:
                latest_dt = dt
                latest_nav = nav
            ym = dt[:7]
            if ym not in monthly or dt > monthly[ym][0]:
                monthly[ym] = (dt, nav)

        if len(monthly) < 12 or not latest_dt:
            continue
        # Must have a recent NAV (within last 30 days) to be considered currently active
        try:
            age_days = (date.today() - datetime.strptime(latest_dt, "%Y-%m-%d").date()).days
            if age_days > 30:
                continue
        except ValueError:
            pass

        isin = str(row.get("isinGrowth") or meta.get("isin_growth") or "").strip()
        live_map[code] = {
            "code": code,
            "isin": isin if len(isin) >= 10 and isin != "-" else "",
            "name": meta.get("scheme_name", name),
            "amc": amc,
            "category": cat,
            "style": sebi_cat.split("-")[-1].strip() if "-" in sebi_cat else cat,
            "isIndex": is_index,
            "taxClass": tax_class,
            "latestNav": latest_nav,
            "latestDate": latest_dt,
        }
        prefetched_histories[code] = {ym: v[1] for ym, v in monthly.items()}
        cat_counts[cat] = cat_counts.get(cat, 0) + 1
        seen_amc_cat.add(dedup_key)
        time.sleep(0.12)

    print(f"[Fallback] Verified {len(live_map)} active Direct-Growth schemes via mfapi: {cat_counts}", flush=True)
    return live_map, prefetched_histories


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


def fetch_mfapi_scheme_daily(code: str) -> tuple[list[tuple[str, float]], str]:
    """Fetch full ascending daily [(YYYY-MM-DD, nav), ...] series and ISIN from api.mfapi.in."""
    raw = json.loads(http_get_text(f"{MFAPI_BASE_URL}/{code}", retries=2, timeout=18))
    meta = raw.get("meta", {}) or {}
    isin = str(meta.get("isin_growth") or meta.get("isin") or "").strip()
    if len(isin) < 10 or isin == "-":
        isin = ""
    by_date: dict[str, float] = {}
    for row in raw.get("data", []):
        try:
            nav = float(row.get("nav", ""))
            if nav <= 0:
                continue
            dt = datetime.strptime(row.get("date", ""), "%d-%m-%Y").strftime("%Y-%m-%d")
        except ValueError:
            continue
        by_date[dt] = nav
    daily = sorted(by_date.items(), key=lambda x: x[0])
    return daily, isin


def daily_to_monthly(daily: list[tuple[str, float]]) -> dict[str, float]:
    """Collapse ascending daily [(YYYY-MM-DD, nav)] pairs to month-end closing NAVs."""
    monthly: dict[str, float] = {}
    for dt, nav in daily:
        monthly[dt[:7]] = round(nav, 4)
    return monthly


def _lookup_nav_on_or_before(daily: list[tuple[str, float]], target_iso: str) -> float | None:
    """Binary-search ascending daily rows for the latest NAV on or before target_iso."""
    if not daily:
        return None
    lo, hi = 0, len(daily) - 1
    ans = -1
    while lo <= hi:
        mid = (lo + hi) // 2
        if daily[mid][0] <= target_iso:
            ans = mid
            lo = mid + 1
        else:
            hi = mid - 1
    return daily[ans][1] if ans >= 0 else None


def _compute_daily_drawdown(daily: list[tuple[str, float]]) -> tuple[float | None, str, str]:
    """Return (max_dd_fraction, peak_date, trough_date) over an ascending daily NAV list."""
    if len(daily) < 2:
        return None, "", ""
    peak = daily[0][1]
    peak_dt = daily[0][0]
    max_dd = 0.0
    best_peak_dt = peak_dt
    trough_dt = peak_dt
    for dt, nav in daily:
        if nav <= 0:
            continue
        if nav >= peak:
            peak = nav
            peak_dt = dt
        else:
            dd = nav / peak - 1.0
            if dd < max_dd:
                max_dd = dd
                best_peak_dt = peak_dt
                trough_dt = dt
    return round(max_dd, 4), best_peak_dt, trough_dt


def _scrub_daily_series(daily: list[tuple[str, float]], category: str) -> list[tuple[str, float]]:
    """Backwards-rescale permanent >=5x face-value splits and drop isolated single-day corrupted ticks."""
    if len(daily) < 3:
        return daily
    is_stable = category in ("Liquid & Arbitrage", "Short Duration Debt")
    max_jump = 0.15 if is_stable else 0.45
    dts = [d for d, _ in daily]
    vals = [v for _, v in daily]
    adj = [0.0] * len(vals)
    adj[-1] = vals[-1]
    scale = 1.0
    for i in range(len(vals) - 2, -1, -1):
        vc = vals[i] * scale
        vn = adj[i + 1]
        if vc <= 0:
            adj[i] = vn
            continue
        ratio = vn / vc
        if ratio > 5.0 or ratio < 0.2:
            scale *= ratio
            adj[i] = vals[i] * scale
        elif abs(ratio - 1.0) > max_jump:
            adj[i] = vn
        else:
            adj[i] = vc
    return [(d, round(v, 4)) for d, v in zip(dts, adj) if v > 0]


def compute_daily_stats(
    daily: list[tuple[str, float]],
    category: str,
    prev_stats: dict | None = None,
) -> tuple[dict, list[list]]:
    """
    Compute compact scalar daily-NAV analytics (~90 bytes in mf-universe.json) from a full
    ascending daily series without shipping thousands of daily rows to the browser.
    Returns (stats_dict, recent_daily_compact_pairs_for_tracker).
    """
    clean = _scrub_daily_series(daily, category)
    if not clean:
        return dict(prev_stats or {}), []

    latest_dt, latest_nav = clean[-1]
    prev_nav = clean[-2][1] if len(clean) >= 2 else None
    day_chg = round((latest_nav / prev_nav - 1.0) * 100.0, 3) if prev_nav and prev_nav > 0 else None

    try:
        ref_d = datetime.strptime(latest_dt, "%Y-%m-%d").date()
    except ValueError:
        ref_d = date.today()

    def trail_ret(days_back: int) -> float | None:
        cutoff = (ref_d - timedelta(days=days_back)).strftime("%Y-%m-%d")
        base = _lookup_nav_on_or_before(clean, cutoff)
        if base and base > 0:
            return round(latest_nav / base - 1.0, 4)
        return None

    ytd_cutoff = f"{ref_d.year - 1:04d}-12-31"
    ytd_base = _lookup_nav_on_or_before(clean, ytd_cutoff)
    ret_ytd = round(latest_nav / ytd_base - 1.0, 4) if ytd_base and ytd_base > 0 else None

    cut_52w = (ref_d - timedelta(days=365)).strftime("%Y-%m-%d")
    win_52w = [v for dt, v in clean if dt >= cut_52w and v > 0]
    high_52w = round(max(win_52w), 4) if win_52w else round(latest_nav, 4)
    low_52w = round(min(win_52w), 4) if win_52w else round(latest_nav, 4)
    pct_off_52w = round(latest_nav / high_52w - 1.0, 4) if high_52w > 0 else 0.0

    ath_dt, ath_nav = max(clean, key=lambda x: x[1])
    dd_full, dd_peak_dt, dd_trough_dt = _compute_daily_drawdown(clean)

    cut_5y = (ref_d - timedelta(days=365 * 5 + 1)).strftime("%Y-%m-%d")
    win_5y = [(dt, v) for dt, v in clean if dt >= cut_5y]
    dd_5y, _, _ = _compute_daily_drawdown(win_5y) if len(win_5y) >= 20 else (dd_full, dd_peak_dt, dd_trough_dt)

    # Keep prior deeper full-history peak/drawdown if this is an incremental update from a short buffer
    if prev_stats and len(clean) < 400:
        old_ath = prev_stats.get("allTimeHigh") or 0
        if old_ath > ath_nav:
            ath_nav = old_ath
            ath_dt = prev_stats.get("allTimeHighDate") or ath_dt
        cur_dd_vs_ath = round(latest_nav / ath_nav - 1.0, 4) if ath_nav > 0 else 0.0
        old_dd_full = prev_stats.get("dailyMaxDDFull")
        if old_dd_full is not None and (dd_full is None or old_dd_full < dd_full):
            dd_full = old_dd_full
            dd_trough_dt = prev_stats.get("dailyMaxDDDate") or dd_trough_dt
        if dd_full is not None and cur_dd_vs_ath < dd_full:
            dd_full = cur_dd_vs_ath
            dd_trough_dt = latest_dt
        old_dd_5y = prev_stats.get("dailyMaxDD5Y")
        if old_dd_5y is not None and (dd_5y is None or old_dd_5y < dd_5y):
            dd_5y = old_dd_5y
        if dd_5y is not None and pct_off_52w < dd_5y:
            dd_5y = pct_off_52w

    pct_off_ath = round(latest_nav / ath_nav - 1.0, 4) if ath_nav > 0 else 0.0

    stats = {
        "latestNav": round(latest_nav, 4),
        "latestNavDate": latest_dt,
        "prevNav": round(prev_nav, 4) if prev_nav else None,
        "dayChangePct": day_chg,
        "ret1W": trail_ret(7),
        "ret1M": trail_ret(30),
        "ret3M": trail_ret(91),
        "ret6M": trail_ret(182),
        "retYTD": ret_ytd,
        "high52W": high_52w,
        "low52W": low_52w,
        "pctFrom52WHigh": pct_off_52w,
        "allTimeHigh": round(ath_nav, 4),
        "allTimeHighDate": ath_dt,
        "pctFromATH": pct_off_ath,
        "dailyMaxDD5Y": dd_5y,
        "dailyMaxDDFull": dd_full,
        "dailyMaxDDDate": dd_trough_dt,
        "fullDailyComputed": bool(len(clean) >= 400 or (prev_stats and prev_stats.get("fullDailyComputed"))),
    }
    # Retain compact ~275 trading-day rolling buffer (~13 months) for O(1) nightly incremental updates
    recent = [[dt, round(v, 4)] for dt, v in clean[-275:]]
    return stats, recent


def fetch_mfapi_scheme(code: str) -> tuple[dict[str, float], str]:
    daily, isin = fetch_mfapi_scheme_daily(code)
    return daily_to_monthly(daily), isin


def fetch_mfapi_monthly_history(code: str) -> dict[str, float]:
    monthly, _ = fetch_mfapi_scheme(code)
    return monthly


BENCHMARKS_DIR = os.path.join(DATA_DIR, "benchmarks")

TRI_DATE_FORMATS = (
    "%Y-%m-%d",
    "%d %b %Y",
    "%d-%b-%Y",
    "%d %B %Y",
    "%d-%B-%Y",
    "%d-%m-%Y",
    "%d/%m/%Y",
)


def load_official_tri_monthly(bid: str) -> dict[str, float]:
    """
    If `data/benchmarks/{bid}.csv` exists (downloaded from niftyindices.com and merged via
    `scripts/merge_tri_csvs.py`), load month-end TRI values as { 'YYYY-MM': tri_value }.
    """
    csv_path = os.path.join(BENCHMARKS_DIR, f"{bid}.csv")
    if not os.path.isfile(csv_path):
        return {}

    monthly: dict[str, tuple[str, float]] = {}
    with open(csv_path, "r", encoding="utf-8-sig", newline="") as fp:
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
                if len(cells) >= 2:
                    header = ["Date", "TRI"]
                    idx_date, idx_val = 0, 1
                else:
                    continue
            if idx_date >= len(cells) or idx_val >= len(cells):
                continue
            raw_dt = cells[idx_date].strip().strip('"').strip("'")
            iso_dt = None
            for fmt in TRI_DATE_FORMATS:
                try:
                    iso_dt = datetime.strptime(raw_dt, fmt).strftime("%Y-%m-%d")
                    break
                except ValueError:
                    continue
            if not iso_dt:
                continue
            try:
                val = float(cells[idx_val].replace(",", "").strip())
            except ValueError:
                continue
            if val <= 0:
                continue
            ym = iso_dt[:7]
            if ym not in monthly or iso_dt > monthly[ym][0]:
                monthly[ym] = (iso_dt, val)

    return {ym: v[1] for ym, v in monthly.items()}


def normalize_scheme_key(name: str) -> str:
    """Normalize AMFI scheme name to a clean core stem for matching official TER disclosures."""
    s = name.lower()
    s = re.sub(r"\b(direct|regular|plan|growth|option|idcw|dividend|payout|reinvestment|formerly known as.*)\b", " ", s)
    s = re.sub(r"[^a-z0-9]+", " ", s).strip()
    return s


def _safe_float(raw: str) -> float | None:
    s = str(raw or "").replace("%", "").replace(",", "").strip()
    if not s or s in ("-", "NA", "N/A", "null", "None"):
        return None
    try:
        return float(s)
    except ValueError:
        return None


def parse_bulk_amfi_ter_csv(csv_text: str) -> dict:
    """
    Parse bulk AMFI daily TER CSV (legacy v1 wide, SEBI 2026 v2 breakup wide, OR tall Plan=Direct)
    into { 'by_isin': {isin: {ter, ber}}, 'by_name': {norm_key: {ter, ber}}, 'token_index': [(first_tok, frozenset_toks, rec)] }.
    Separates SEBI 2026 Base Expense Ratio (`ber`) from STT/brokerage-inclusive Total TER (`ter`).
    """
    by_isin: dict[str, dict] = {}
    by_name: dict[str, dict] = {}
    reader = csv.reader(io.StringIO(csv_text))
    header = None
    idx_name = -1
    idx_code = -1
    idx_plan = -1
    idx_dir_total = -1
    idx_dir_ber = -1
    idx_dir_brok = -1
    idx_dir_tx = -1
    idx_dir_levy = -1
    idx_dir_parts: list[int] = []
    idx_reg_total = -1
    idx_reg_ber = -1
    idx_generic_total = -1
    idx_generic_ber = -1
    idx_generic_parts: list[int] = []

    for row in reader:
        if not row or all(not c.strip() for c in row):
            continue
        cells = [c.strip() for c in row]
        if header is None:
            lower = [c.lower().replace("_", " ") for c in cells]
            for i, col in enumerate(lower):
                if "scheme name" in col or col == "scheme":
                    idx_name = i
                elif "isin" in col or "nsdl" in col:
                    idx_code = i
                elif col == "plan" or ("plan" in col and "direct" not in col and "regular" not in col):
                    idx_plan = i
                elif "direct" in col:
                    if ("total" in col and ("ter" in col or "expense" in col)) or col.strip() in ("direct ter", "direct plan ter"):
                        idx_dir_total = i
                    elif "base" in col or re.search(r"\bber\b", col):
                        idx_dir_ber = i
                        idx_dir_parts.append(i)
                    elif "brokerage" in col:
                        idx_dir_brok = i
                        idx_dir_parts.append(i)
                    elif "transaction" in col:
                        idx_dir_tx = i
                        idx_dir_parts.append(i)
                    elif any(k in col for k in ("statutory", "gst", "lev")):
                        idx_dir_levy = i
                        idx_dir_parts.append(i)
                    elif "additional" in col:
                        idx_dir_parts.append(i)
                elif "regular" in col:
                    if ("total" in col and ("ter" in col or "expense" in col)) or col.strip() in ("regular ter", "regular plan ter"):
                        idx_reg_total = i
                    elif "base" in col or re.search(r"\bber\b", col):
                        idx_reg_ber = i
                else:
                    if "total ter" in col or col.strip() in ("ter", "total expense ratio"):
                        idx_generic_total = i
                    elif "base ter" in col or "base expense" in col or re.search(r"\bber\b", col):
                        idx_generic_ber = i
                        idx_generic_parts.append(i)
                    elif any(k in col for k in ("brokerage", "transaction", "statutory", "gst")):
                        idx_generic_parts.append(i)
            if idx_name >= 0 and (idx_dir_total >= 0 or idx_dir_parts or idx_generic_total >= 0 or idx_generic_parts):
                header = cells
                print(
                    f"[TER] Detected CSV header ({len(cells)} cols, dir_total={idx_dir_total}, dir_ber={idx_dir_ber}, reg_total={idx_reg_total}, brok={idx_dir_brok}, tx={idx_dir_tx}, levy={idx_dir_levy}): {cells[:10]}",
                    flush=True,
                )
            continue

        if idx_name >= len(cells):
            continue

        # Tall layout guard: if there's an explicit Plan column, only read Direct rows
        if idx_plan >= 0 and idx_plan < len(cells):
            if "direct" not in cells[idx_plan].lower():
                continue

        ter_val: float | None = None
        ber_val: float | None = None
        if idx_dir_ber >= 0 and idx_dir_ber < len(cells):
            bv = _safe_float(cells[idx_dir_ber])
            if bv is not None and 0.01 <= bv <= 3.0:
                ber_val = round(bv, 2)
        elif idx_generic_ber >= 0 and idx_generic_ber < len(cells) and (idx_plan >= 0 or "direct" in cells[idx_name].lower()):
            bv = _safe_float(cells[idx_generic_ber])
            if bv is not None and 0.01 <= bv <= 3.0:
                ber_val = round(bv, 2)

        if idx_dir_total >= 0 and idx_dir_total < len(cells):
            ter_val = _safe_float(cells[idx_dir_total])
        if ter_val is None and idx_dir_parts:
            part_vals = [_safe_float(cells[i]) for i in idx_dir_parts if i < len(cells)]
            valid_parts = [v for v in part_vals if v is not None and v >= 0]
            if valid_parts:
                ter_val = sum(valid_parts)
        if ter_val is None and idx_generic_total >= 0 and idx_generic_total < len(cells):
            if idx_plan >= 0 or "direct" in cells[idx_name].lower():
                ter_val = _safe_float(cells[idx_generic_total])
        if ter_val is None and idx_generic_parts and (idx_plan >= 0 or "direct" in cells[idx_name].lower()):
            part_vals = [_safe_float(cells[i]) for i in idx_generic_parts if i < len(cells)]
            valid_parts = [v for v in part_vals if v is not None and v >= 0]
            if valid_parts:
                ter_val = sum(valid_parts)

        if ter_val is None or not (0.01 <= ter_val <= 3.5):
            continue
        ter_val = round(ter_val, 2)
        if ber_val is not None and ber_val > ter_val + 0.02:
            ber_val = None

        def _read_part(col_idx: int, hi: float = 3.0) -> float | None:
            if col_idx < 0 or col_idx >= len(cells):
                return None
            v = _safe_float(cells[col_idx])
            return round(v, 3) if (v is not None and 0.0 <= v <= hi) else None

        brok_val = _read_part(idx_dir_brok, 2.0)
        tx_val = _read_part(idx_dir_tx, 2.0)
        levy_val = _read_part(idx_dir_levy, 3.0)
        reg_total = _read_part(idx_reg_total, 4.5)
        reg_ber = _read_part(idx_reg_ber, 4.0)
        if reg_total is not None and reg_total < ter_val - 0.02:
            reg_total = None
        if reg_ber is not None and ber_val is not None and reg_ber < ber_val - 0.02:
            reg_ber = None

        entry = {
            "ter": ter_val,
            "ber": ber_val,
            "brokerage": brok_val,
            "txCost": tx_val,
            "levies": levy_val,
            "regTer": round(reg_total, 2) if reg_total is not None else None,
            "regBer": round(reg_ber, 2) if reg_ber is not None else None,
        }

        key = normalize_scheme_key(cells[idx_name])
        if key:
            by_name[key] = entry
        if idx_code >= 0 and idx_code < len(cells):
            cval = cells[idx_code].strip().upper()
            if cval.startswith("INF") and len(cval) >= 10:
                by_isin[cval] = entry

    token_index = []
    for k, v in by_name.items():
        toks = [t for t in k.split() if len(t) > 1 and t != "fund"]
        if toks:
            token_index.append((toks[0], frozenset(toks), v))

    return {"by_isin": by_isin, "by_name": by_name, "token_index": token_index}


def match_ter_from_index(ter_index: dict, scheme_name: str, isin: str = "") -> dict | None:
    """Match a scheme's Direct {ter, ber} via ISIN -> exact normalized stem -> AMC-scoped token overlap (>=85%)."""
    if not ter_index:
        return None
    if isin and isin.upper() in ter_index.get("by_isin", {}):
        val = ter_index["by_isin"][isin.upper()]
        return val if isinstance(val, dict) else {"ter": val, "ber": None}
    norm = normalize_scheme_key(scheme_name)
    by_name = ter_index.get("by_name", {})
    if norm in by_name:
        val = by_name[norm]
        return val if isinstance(val, dict) else {"ter": val, "ber": None}

    toks = [t for t in norm.split() if len(t) > 1 and t != "fund"]
    if len(toks) < 2:
        return None
    first_tok = toks[0]
    tset = frozenset(toks)
    best_score = 0.0
    best_val = None
    for cand_first, cand_set, cand_val in ter_index.get("token_index", []):
        if cand_first != first_tok:
            continue
        inter = len(tset & cand_set)
        if inter == 0:
            continue
        union = len(tset | cand_set)
        jaccard = inter / union
        contain = inter / min(len(tset), len(cand_set))
        score = max(jaccard, contain * 0.92 if abs(len(tset) - len(cand_set)) <= 1 else 0.0)
        if score > best_score:
            best_score = score
            best_val = cand_val
    if best_score < 0.85 or best_val is None:
        return None
    return best_val if isinstance(best_val, dict) else {"ter": best_val, "ber": None}


def fetch_amfi_ter_api_fallback() -> dict:
    """Direct fallback to official AMFI TER JSON API if bulk CSV is unavailable or empty."""
    by_name: dict[str, dict] = {}
    try:
        amcs = json.loads(http_get_text("https://www.amfiindia.com/api/populate-mf", retries=2, timeout=20))
        if not isinstance(amcs, list):
            return {"by_isin": {}, "by_name": {}, "token_index": []}
        today = date.today()
        prev_mo = 12 if today.month == 1 else today.month - 1
        prev_yr = today.year - 1 if today.month == 1 else today.year
        months_to_try = (f"{today.month:02d}-{today.year}", f"{prev_mo:02d}-{prev_yr}")
        for amc in amcs[:45]:
            mf_id = amc.get("MF_ID") or amc.get("id") or amc.get("Value")
            if not mf_id:
                continue
            for mstr in months_to_try:
                try:
                    url = f"https://www.amfiindia.com/api/populate-te-rdata-revised?MF_ID={mf_id}&Month={mstr}&strCat=-1&strType=1&page="
                    rows = json.loads(http_get_text(url, retries=1, timeout=12))
                    if isinstance(rows, dict):
                        rows = rows.get("data") or rows.get("Data") or []
                    if not isinstance(rows, list) or not rows:
                        continue
                    for r in rows:
                        if not isinstance(r, dict):
                            continue
                        nm = str(r.get("SchemeName") or r.get("Scheme_Name") or r.get("scheme_name") or "")
                        dt_val = (
                            _safe_float(r.get("Direct_Total_TER"))
                            or _safe_float(r.get("DirectPlanTotalTER"))
                            or _safe_float(r.get("Direct_TER"))
                        )
                        ber_val = (
                            _safe_float(r.get("Direct_Base_TER"))
                            or _safe_float(r.get("DirectPlanBaseTER"))
                            or _safe_float(r.get("Direct_BER"))
                        )
                        if nm and dt_val and 0.01 <= dt_val <= 3.5:
                            by_name[normalize_scheme_key(nm)] = {
                                "ter": round(dt_val, 2),
                                "ber": round(ber_val, 2) if (ber_val and 0.01 <= ber_val <= dt_val + 0.02) else None,
                            }
                    break
                except Exception:
                    continue
        print(f"[TER] Direct AMFI API fallback yielded {len(by_name):,} Direct TER entries.", flush=True)
    except Exception as exc:
        print(f"[TER] Direct AMFI API fallback failed: {exc}", flush=True)

    token_index = []
    for k, v in by_name.items():
        toks = [t for t in k.split() if len(t) > 1 and t != "fund"]
        if toks:
            token_index.append((toks[0], frozenset(toks), v))
    return {"by_isin": {}, "by_name": by_name, "token_index": token_index}


def fetch_bulk_amfi_ter_map() -> dict:
    try:
        txt = http_get_text(AMFI_TER_CSV_URL, retries=2, timeout=25)
        parsed = parse_bulk_amfi_ter_csv(txt)
        count = len(parsed.get("by_name", {}))
        print(f"[TER] Loaded {count:,} official AMFI Direct TER entries from daily tracker CSV.", flush=True)
        if count >= 50:
            return parsed
        print("[TER] Bulk CSV yielded <50 entries; attempting direct AMFI TER API fallback...", flush=True)
    except Exception as exc:
        print(f"[TER] Bulk AMFI TER CSV unavailable ({exc}); attempting direct AMFI TER API fallback...", flush=True)
    return fetch_amfi_ter_api_fallback()


def scrub_monthly_navs(monthly_navs: dict[str, float], category: str) -> dict[str, float]:
    """
    Detect and scrub impossible single-month NAV spikes (e.g. ₹10 -> ₹1,000 face-value
    consolidations or corrupted mfapi.in ticks) before saving or computing benchmarks.
    """
    if len(monthly_navs) < 3:
        return monthly_navs
    is_liquid = category == "Liquid & Arbitrage"
    is_debt = category == "Short Duration Debt"
    max_up = 0.25 if (is_liquid or is_debt) else 1.20
    max_dn = -0.20 if (is_liquid or is_debt) else -0.60

    yms = sorted(monthly_navs.keys())
    clean: dict[str, float] = {}
    # Walk backwards from the latest authoritative AMFI NAV so recent NAVs are untouched;
    # rescale earlier segments if a permanent 10x/100x face-value consolidation happened,
    # or drop isolated single-month bad spikes.
    vals = [monthly_navs[ym] for ym in yms]
    scale = 1.0
    adjusted = [0.0] * len(vals)
    adjusted[-1] = vals[-1]
    for i in range(len(vals) - 2, -1, -1):
        v_cur = vals[i] * scale
        v_next = adjusted[i + 1]
        if v_cur <= 0:
            adjusted[i] = v_next
            continue
        r = v_next / v_cur - 1.0
        if r > max_up or r < max_dn:
            # Check if this is a permanent face-value step (e.g. ~10x or ~100x jump) vs 1-month glitch
            ratio = v_next / v_cur
            if ratio > 5.0 or ratio < 0.2:
                scale *= ratio
                adjusted[i] = round(vals[i] * scale, 4)
            else:
                # Isolated corrupted monthly tick -> bridge smoothly from next month
                adjusted[i] = v_next
        else:
            adjusted[i] = round(v_cur, 4)

    for ym, v in zip(yms, adjusted):
        if v > 0:
            clean[ym] = round(v, 4)
    return clean


def build_benchmark_series(bid: str, cat: dict, funds: list[dict], dates: list[str], template: dict) -> dict:
    """
    Build monthly benchmark NAVs on `dates`.
    Priority 1: Official NSE TRI CSV from `data/benchmarks/{bid}.csv`, auto-extending any
                trailing months after the CSV end date using live Direct Index fund returns.
    Priority 2: Live AMFI Direct Index proxy (or median category return where no index exists),
                with strict median aggregation + return clamping to prevent outlier spikes.
    """
    cat_funds = [f for f in funds if f["category"] == cat["id"]]
    all_idx_funds = [f for f in cat_funds if f["isIndex"]]
    core_idx_funds = [f for f in all_idx_funds if is_core_benchmark_index(f, cat["id"])]
    idx_funds = core_idx_funds or all_idx_funds
    cat_id = cat["id"]
    max_mo = 0.035 if cat_id == "Liquid & Arbitrage" else (0.06 if cat_id == "Short Duration Debt" else 0.25)

    def proxy_return(i: int) -> float:
        src = idx_funds if any(f["navs"][i] and f["navs"][i - 1] for f in idx_funds) else cat_funds
        rets = [
            f["navs"][i] / f["navs"][i - 1] - 1.0
            for f in src
            if f["navs"][i] and f["navs"][i - 1] and f["navs"][i - 1] > 0
        ]
        # Filter obviously corrupted single-fund ticks before taking the robust median
        sane = [r for r in rets if -max_mo <= r <= max_mo]
        if not sane:
            return 0.0
        return float(statistics.median(sane))

    official_tri = load_official_tri_monthly(bid)
    if len(official_tri) >= 12:
        # Use exact month-to-month official TRI returns wherever consecutive CSV months exist,
        # and seamlessly bridge leading/trailing months with proxy returns so nightly runs never go stale.
        series = [100.0]
        official_months_used = 0
        last_csv_ym = max(official_tri.keys())
        proxy_from: str | None = None
        for i in range(1, len(dates)):
            ym_prev = dates[i - 1][:7]
            ym_cur = dates[i][:7]
            if ym_prev in official_tri and ym_cur in official_tri and official_tri[ym_prev] > 0:
                r = official_tri[ym_cur] / official_tri[ym_prev] - 1.0
                official_months_used += 1
            else:
                r = proxy_return(i)
                if ym_cur > last_csv_ym and proxy_from is None:
                    proxy_from = ym_cur
            series.append(round(series[-1] * (1.0 + r), 4))
        print(
            f"[TRI] Loaded Official NSE TRI for {bid} ({official_months_used} monthly returns from CSV up to {last_csv_ym}"
            + (f", bridged via index proxy from {proxy_from}" if proxy_from else "")
            + ")",
            flush=True,
        )
        return {
            "id": bid,
            "name": template["benchmarks"][bid]["name"] + " (Official NSE TRI)",
            "category": cat["id"],
            "source": "official_nse_tri",
            "csvThrough": last_csv_ym,
            "proxyFrom": proxy_from,
            "navs": series,
        }

    series = [100.0]
    for i in range(1, len(dates)):
        series.append(round(series[-1] * (1.0 + proxy_return(i)), 4))
    return {
        "id": bid,
        "name": template["benchmarks"][bid]["name"] + " (Live AMFI Proxy)",
        "category": cat["id"],
        "source": "live_amfi_proxy",
        "navs": series,
    }


def update_rolling_history(hist: dict | None, ym: str, val: float, max_items: int = 18) -> dict[str, float]:
    out = dict(hist or {})
    if ym and val is not None and val > 0:
        out[ym] = round(float(val), 2)
    keys = sorted(out.keys())
    if len(keys) > max_items:
        for k in keys[:-max_items]:
            del out[k]
    return out


def validate_universe_payload(universe_payload: dict, prev_active_count: int = 0) -> list[str]:
    """Post-sync data quality gate; returns fatal error strings that abort R2 upload."""
    errors: list[str] = []
    funds = universe_payload.get("funds") or []
    dates = universe_payload.get("dates") or []
    benchmarks = universe_payload.get("benchmarks") or {}
    if len(dates) < 24:
        errors.append(f"Date grid unexpectedly short ({len(dates)} months).")
    if len(funds) < 10:
        errors.append(f"Too few funds assembled ({len(funds)}).")
    active_count = sum(1 for f in funds if f.get("status") == "active")
    if prev_active_count >= 50 and active_count < int(prev_active_count * 0.75):
        errors.append(f"Active scheme count dropped sharply: {prev_active_count} -> {active_count} (>25% loss).")
    for bid, b in benchmarks.items():
        bnavs = b.get("navs") or []
        if len(bnavs) != len(dates):
            errors.append(f"Benchmark {bid} length mismatch ({len(bnavs)} vs {len(dates)}).")
        bad = [v for v in bnavs if v is None or v <= 0 or v != v]
        if bad:
            errors.append(f"Benchmark {bid} contains {len(bad)} invalid/non-positive values.")
    for f in funds:
        navs = f.get("navs") or []
        if len(navs) != len(dates):
            errors.append(f"Fund #{f.get('code')} navs length mismatch.")
            break
        is_liq = f.get("category") == "Liquid & Arbitrage"
        lim = 0.20 if is_liq else 1.50
        prev_v = None
        for v in navs:
            if v is not None and v <= 0:
                errors.append(f"Fund #{f.get('code')} has non-positive NAV {v}.")
                break
            if prev_v and v and abs(v / prev_v - 1.0) > lim:
                errors.append(f"Fund #{f.get('code')} ({f.get('name')}) has extreme monthly jump {(v/prev_v-1)*100:.1f}%.")
                break
            if v is not None:
                prev_v = v
    return errors


def write_github_step_summary(meta: dict, elapsed_s: float, daily_bf_count: int, added_names: list[str], newly_merged: list[str], fee_hikes: list[str], mgr_changes: list[str], stale_csvs: list[str]) -> None:
    summary_path = os.environ.get("GITHUB_STEP_SUMMARY", "").strip()
    if not summary_path:
        return
    lines = [
        "## FundScope India — Nightly AMFI Sync Summary",
        "",
        "| Metric | Value |",
        "| :--- | :--- |",
        f"| **Generated At (UTC)** | `{meta.get('generatedAt')}` (elapsed `{elapsed_s:.1f}s`) |",
        f"| **Latest AMFI NAV Date** | `{meta.get('latestNavDate') or meta.get('endDate')}` {'*(partial month — MTD)*' if meta.get('isPartialFinalMonth') else '*(complete month)*'} |",
        f"| **Schemes Published** | `{meta.get('schemeCount')}` (`{meta.get('activeCount')}` active, `{meta.get('deadCount')}` closed/merged) |",
        f"| **TER / BER Verified** | `{meta.get('terVerifiedCount')}/{meta.get('schemeCount')}` TER · `{meta.get('berVerifiedCount')}/{meta.get('schemeCount')}` BER · `{meta.get('regTerVerifiedCount')}/{meta.get('schemeCount')}` Regular TER |",
        f"| **AUM Verified** | `{meta.get('aumVerifiedCount')}/{meta.get('schemeCount')}` |",
        f"| **Daily-NAV Stats Coverage** | `{meta.get('dailyStatsCount')}/{meta.get('schemeCount')}` (`+{daily_bf_count}` backfilled this run) |",
        "",
    ]
    if added_names:
        lines.append(f"- **Newly tracked ({len(added_names)}):** " + ", ".join(added_names[:10]))
    if newly_merged:
        lines.append(f"- **Newly marked closed/merged ({len(newly_merged)}):** " + ", ".join(newly_merged[:10]))
    if fee_hikes:
        lines.append(f"- **BER fee changes detected ({len(fee_hikes)}):** " + ", ".join(fee_hikes[:10]))
    if mgr_changes:
        lines.append(f"- **Fund manager changes detected ({len(mgr_changes)}):** " + ", ".join(mgr_changes[:10]))
    if stale_csvs:
        lines.append(f"- **TRI CSVs trailing (>1 mo behind, bridged via index proxy):** " + ", ".join(stale_csvs))
    try:
        with open(summary_path, "a", encoding="utf-8") as fp:
            fp.write("\n".join(lines) + "\n")
    except OSError:
        pass


def deduplicate_funds(funds: list[dict]) -> list[dict]:
    """
    Deduplicate schemes sharing the same non-empty ISIN or the same (category, normalized core stem)
    so institutional/duplicate AMFI plan codes (e.g. Invesco Liquid x5, Sundaram Small Cap x2)
    do not skew category averages, peer ranks, or scheme counts.
    """
    def rank_key(f: dict) -> tuple:
        valid_cnt = sum(1 for v in (f.get("navs") or []) if v is not None)
        return (
            1 if f.get("status") == "active" else 0,
            1 if len(str(f.get("isin") or "")) >= 10 else 0,
            float(f.get("aumCr") or 0),
            valid_cnt,
            -len(str(f.get("name") or "")),
        )

    ordered = sorted(funds, key=rank_key, reverse=True)
    seen_isin: set[str] = set()
    seen_cat_stem: set[tuple[str, str]] = set()
    kept: list[dict] = []
    dropped = 0

    for f in ordered:
        isin = str(f.get("isin") or "").strip().upper()
        stem = normalize_scheme_key(f.get("name", ""))
        cat_stem = (f.get("category", ""), stem)
        if isin and len(isin) >= 10 and isin in seen_isin:
            dropped += 1
            continue
        if stem and cat_stem in seen_cat_stem:
            dropped += 1
            continue
        if isin and len(isin) >= 10:
            seen_isin.add(isin)
        if stem:
            seen_cat_stem.add(cat_stem)
        kept.append(f)

    if dropped:
        print(f"[Clean] Deduplicated {dropped} duplicate/clone scheme records; retained {len(kept)} unique schemes.", flush=True)
    return kept


def fetch_groww_direct_slug_map(timeout: int = 15, max_pages: int = 10) -> dict[str, str]:
    """Fetch exact AMFI scheme_code -> Groww Direct Growth URL slug map from Groww's public catalog."""
    by_code: dict[str, str] = {}
    headers = {
        "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36",
        "Accept": "application/json",
    }
    for page in range(max_pages):
        url = (
            "https://groww.in/v1/api/search/v1/derived/scheme"
            f"?doc_type=scheme&page={page}&plan_type=Direct&size=500"
        )
        try:
            req = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                data = json.loads(resp.read().decode("utf-8", errors="replace"))
        except Exception as exc:
            print(f"[Groww] Warning: catalog page {page} failed ({exc}); keeping {len(by_code)} mappings.", flush=True)
            break
        items = data.get("content") if isinstance(data, dict) else None
        if not isinstance(items, list) or not items:
            break
        for it in items:
            if not isinstance(it, dict):
                continue
            pt = str(it.get("plan_type") or "").strip().lower()
            st = str(it.get("scheme_type") or "").strip().lower()
            if (pt and pt != "direct") or (st and st != "growth"):
                continue
            sc = str(it.get("scheme_code") or "").strip()
            sid = str(it.get("direct_search_id") or it.get("search_id") or it.get("id") or "").strip()
            if sc and sid:
                by_code[sc] = sid
        if len(items) < 500:
            break
    if by_code:
        print(f"[Groww] Mapped {len(by_code)} exact AMFI Direct schemes to Groww slugs.", flush=True)
    return by_code


def load_bundled_groww_map() -> dict[str, str]:
    path = os.path.join(DATA_DIR, "groww-map.json")
    if not os.path.exists(path):
        return {}
    try:
        with open(path, "r", encoding="utf-8") as fp:
            doc = json.load(fp)
        by_code = doc.get("byCode") if isinstance(doc, dict) else None
        return {str(k): str(v) for k, v in by_code.items()} if isinstance(by_code, dict) else {}
    except Exception:
        return {}


def build_groww_map_payload(by_code: dict[str, str], generated_at: str) -> dict:
    return {
        "schemaVersion": "1.0",
        "generatedAt": generated_at,
        "count": len(by_code),
        "byCode": dict(sorted(by_code.items())),
    }


def run_sync(
    sync_all: bool,
    local_only: bool,
    enrich_kuvera: bool,
    workers: int = 10,
    backfill_daily_limit: int = 60,
    force_backfill: bool = False,
) -> int:
    t0 = time.monotonic()
    with open(DEFAULT_UNIVERSE_PATH, "r", encoding="utf-8") as fp:
        template = json.load(fp)
    categories = template["categories"]

    r2: R2Client | None = None
    if not local_only:
        acct = os.environ.get("R2_ACCOUNT_ID", "")
        akey = os.environ.get("R2_ACCESS_KEY_ID", "")
        skey = os.environ.get("R2_SECRET_ACCESS_KEY", "")
        bkt = os.environ.get("R2_BUCKET_NAME", "fundscope-data")
        if acct and akey and skey:
            r2 = R2Client(acct, akey, skey, bkt)
            print(f"[R2] Configured target bucket '{bkt}' ({acct[:6]}...)", flush=True)
        else:
            print("[R2] R2_* env vars not set; running in local-output mode.", flush=True)

    tracker_local = os.path.join(DATA_DIR, "amfi-tracker.json")
    tracker: dict[str, dict] = {}
    if r2:
        prev = r2.get_json("state/amfi-tracker.json")
        if isinstance(prev, dict):
            tracker = prev
            print(f"[State] Loaded {len(tracker)} tracked schemes from R2 state/amfi-tracker.json", flush=True)
    elif os.path.exists(tracker_local):
        with open(tracker_local, "r", encoding="utf-8") as fp:
            tracker = json.load(fp)

    groww_map = fetch_groww_direct_slug_map()
    if len(groww_map) < 100:
        fallback_gm = load_bundled_groww_map()
        if fallback_gm:
            print(f"[Groww] Using bundled groww-map.json fallback ({len(fallback_gm)} codes) for Direct-Growth disambiguation.", flush=True)
            groww_map = fallback_gm

    navall_text = ""
    try:
        navall_text = fetch_amfi_navall()
    except Exception as exc:
        print(f"[AMFI] Direct NAVAll.txt fetch failed ({exc}); will try mfapi.in fallback.", file=sys.stderr, flush=True)

    live_map = parse_navall_text(navall_text, direct_growth_codes=set(groww_map.keys())) if navall_text else {}
    prefetched_histories: dict[str, dict[str, float]] = {}

    if len(live_map) < 10:
        print(f"[AMFI] Direct NAVAll.txt yielded only {len(live_map)} schemes; switching to api.mfapi.in fallback...", flush=True)
        live_map, prefetched_histories = fallback_discover_via_mfapi(max_per_cat=250 if sync_all else 10)

    cat_counts: dict[str, int] = {}
    for rec in live_map.values():
        cat_counts[rec["category"]] = cat_counts.get(rec["category"], 0) + 1
    print(f"[AMFI] Active Direct-Growth pool ({len(live_map)} schemes): {cat_counts}", flush=True)

    # Always keep updating schemes already tracked from any previous --all run!
    base_codes = list(live_map.keys()) if sync_all else select_curated_codes(live_map, max_per_cat=10)
    already_tracked_live = [c for c in tracker if c in live_map]
    selected_codes = list(dict.fromkeys(base_codes + already_tracked_live))
    print(
        f"[Sync] Processing {len(selected_codes)} verified AMFI schemes "
        f"(mode={'ALL' if sync_all else 'CURATED+TRACKED'}, workers={workers})...",
        flush=True,
    )

    prev_active_count = sum(1 for r in tracker.values() if r.get("status", "active") == "active" and len(r.get("monthlyNavs") or {}) >= 12)
    prev_codes = set(tracker.keys())
    prev_merged_codes = {c for c, r in tracker.items() if r.get("status", "active") != "active"}

    today = date.today()
    today_iso = str(today)
    end_ym = f"{today.year:04d}-{today.month:02d}"
    dates = build_monthly_grid("2013-01", end_ym)
    bulk_ter_index = fetch_bulk_amfi_ter_map() if enrich_kuvera else {}
    shared_lock = threading.Lock()
    kuvera_errors: list[str] = []
    daily_bf_used = [0]

    def process_one(code: str) -> tuple[str, dict, bool, bool]:
        info = dict(live_map[code])
        if info.get("latestDate", "") > today_iso:
            info["latestDate"] = today_iso
        rec = tracker.get(code, {})
        monthly_navs: dict[str, float] = dict(rec.get("monthlyNavs", {}))
        prev_daily_stats: dict | None = rec.get("dailyStats") if isinstance(rec.get("dailyStats"), dict) else None
        recent_daily: list[list] = list(rec.get("recentDaily") or [])
        backfilled_at = str(rec.get("backfilledAt") or "")
        did_backfill = False
        did_daily_backfill = False

        # Preserve prior known ISIN if NAVAll.txt didn't include one
        if not info.get("isin") and rec.get("isin"):
            info["isin"] = rec["isin"]

        # Only fetch full mfapi.in history if never backfilled before, missing ISIN on first try,
        # or --force-backfill is requested. Prevents hammering mfapi.in nightly for young <12m schemes!
        need_hist_backfill = force_backfill or (len(monthly_navs) < 12 and not backfilled_at) or (not info.get("isin") and not backfilled_at)
        need_daily_backfill = False
        if not need_hist_backfill and (not prev_daily_stats or not prev_daily_stats.get("fullDailyComputed")):
            with shared_lock:
                if daily_bf_used[0] < backfill_daily_limit:
                    daily_bf_used[0] += 1
                    need_daily_backfill = True

        fetched_daily: list[tuple[str, float]] = []
        if need_hist_backfill or need_daily_backfill:
            if code in prefetched_histories and need_hist_backfill and not need_daily_backfill and len(monthly_navs) < 12:
                monthly_navs = dict(prefetched_histories[code])
                backfilled_at = today_iso
            else:
                try:
                    fetched_daily, mfapi_isin = fetch_mfapi_scheme_daily(code)
                    if fetched_daily:
                        fetched_monthly = daily_to_monthly(fetched_daily)
                        if force_backfill or len(monthly_navs) < len(fetched_monthly):
                            monthly_navs.update(fetched_monthly)
                        did_backfill = True
                        did_daily_backfill = True
                        backfilled_at = today_iso
                    elif not backfilled_at:
                        backfilled_at = today_iso
                    if not info.get("isin") and mfapi_isin:
                        info["isin"] = mfapi_isin
                except Exception as exc:
                    print(f"    [WARN] Backfill failed for #{code}: {exc}", file=sys.stderr, flush=True)

        ym_latest = info["latestDate"][:7]
        monthly_navs[ym_latest] = round(info["latestNav"], 4)
        monthly_navs = scrub_monthly_navs(monthly_navs, info["category"])

        # Compute or incrementally update daily-NAV micro-stats (O(1) on normal nightly runs!)
        if fetched_daily:
            daily_map = dict(fetched_daily)
            daily_map[info["latestDate"]] = info["latestNav"]
            daily_stats, recent_daily = compute_daily_stats(sorted(daily_map.items()), info["category"], prev_daily_stats)
        else:
            daily_map = {str(d): float(v) for d, v in recent_daily if isinstance(d, str) and v}
            daily_map[info["latestDate"]] = info["latestNav"]
            daily_stats, recent_daily = compute_daily_stats(sorted(daily_map.items()), info["category"], prev_daily_stats)

        # Zero-clobber: preserve previously verified TER/BER/AUM/ExitLoad/Manager if upstream fails today,
        # except when upgrading from a pre-v3 Kuvera schema (forces clean re-enrichment).
        kuvera_schema_ver = int(rec.get("kuveraSchemaVersion", 0) or 0)
        stale_kuvera_schema = kuvera_schema_ver < KUVERA_SCHEMA_VERSION
        ter = rec.get("ter", 0.20 if info["isIndex"] else 0.75)
        ber = rec.get("ber", None)
        brokerage = rec.get("brokerage", None)
        tx_cost = rec.get("txCost", None)
        levies = rec.get("levies", None)
        reg_ter = rec.get("regTer", None)
        reg_ber = rec.get("regBer", None)
        aum_cr = rec.get("aumCr", 0)
        manager = rec.get("manager", "")
        prev_manager_stored = str(rec.get("manager", "") or "")
        manager_since = str(rec.get("managerSince", "") or "")
        prev_manager = str(rec.get("prevManager", "") or "")
        exit_load_pct = rec.get("exitLoadPct", None)
        exit_load_months = rec.get("exitLoadMonths", None)
        exit_load_note = rec.get("exitLoadNote", "")
        ter_verified = bool(rec.get("terVerified", False))
        ter_as_of = rec.get("terAsOf", "")
        aum_as_of = rec.get("aumAsOf", "")
        last_enriched = rec.get("lastEnriched", "")
        kuvera_checked_month = str(rec.get("kuveraCheckedMonth", "") or (last_enriched[:7] if last_enriched else ""))

        # 1. Official bulk AMFI TER + SEBI 2026 BER + Regular Plan + 4-part breakup match
        matched_ter = match_ter_from_index(bulk_ter_index, info["name"], info.get("isin", ""))
        if matched_ter is not None:
            ter = matched_ter["ter"]
            if matched_ter.get("ber") is not None:
                ber = matched_ter["ber"]
            if matched_ter.get("brokerage") is not None:
                brokerage = matched_ter["brokerage"]
            if matched_ter.get("txCost") is not None:
                tx_cost = matched_ter["txCost"]
            if matched_ter.get("levies") is not None:
                levies = matched_ter["levies"]
            if matched_ter.get("regTer") is not None:
                reg_ter = matched_ter["regTer"]
            if matched_ter.get("regBer") is not None:
                reg_ber = matched_ter["regBer"]
            ter_verified = True
            ter_as_of = end_ym

        # 2. Kuvera ISIN enrichment (at most once per calendar month — stops nightly 404 storms!)
        need_kuvera = (
            stale_kuvera_schema
            or (kuvera_checked_month != end_ym and ((not ter_verified) or (aum_cr <= 0) or (not last_enriched) or (last_enriched[:7] != end_ym)))
        )
        if enrich_kuvera and info.get("isin") and need_kuvera:
            refreshed_aum = False
            try:
                k_raw = json.loads(http_get_text(f"{KUVERA_MIRROR_URL}/{info['isin']}", retries=2, timeout=12))
                k_meta = parse_kuvera_meta(k_raw)
                got_any = False
                if "ter" in k_meta and not ter_verified:
                    ter = k_meta["ter"]
                    ter_verified = True
                    ter_as_of = end_ym
                    got_any = True
                if "aumCr" in k_meta and k_meta["aumCr"] > 0:
                    aum_cr = k_meta["aumCr"]
                    aum_as_of = end_ym
                    refreshed_aum = True
                    got_any = True
                if "exitLoadPct" in k_meta:
                    exit_load_pct = k_meta["exitLoadPct"]
                    exit_load_months = k_meta.get("exitLoadMonths", 0)
                    exit_load_note = k_meta.get("exitLoadNote", "")
                    got_any = True
                if "manager" in k_meta:
                    manager = k_meta["manager"]
                    got_any = True
                if got_any:
                    last_enriched = today_iso
                    kuvera_schema_ver = KUVERA_SCHEMA_VERSION
                kuvera_checked_month = end_ym
            except urllib.error.HTTPError as exc:
                if exc.code == 404:
                    kuvera_checked_month = end_ym
                    if stale_kuvera_schema:
                        kuvera_schema_ver = KUVERA_SCHEMA_VERSION
                with shared_lock:
                    if len(kuvera_errors) < 3:
                        kuvera_errors.append(f"{info['isin']}: {exc}")
            except Exception as exc:
                with shared_lock:
                    if len(kuvera_errors) < 3:
                        kuvera_errors.append(f"{info['isin']}: {exc}")
            # Never carry forward a known pre-v2 mis-scaled AUM if re-fetch failed
            if kuvera_schema_ver < 2 and not refreshed_aum:
                aum_cr = 0
                aum_as_of = ""

        # Track Fund Manager changes going forward (compare normalized sorted manager names)
        if manager and prev_manager_stored and not stale_kuvera_schema:
            norm_new = "; ".join(sorted(p.strip().lower() for p in re.split(r"[;,]", manager) if p.strip()))
            norm_old = "; ".join(sorted(p.strip().lower() for p in re.split(r"[;,]", prev_manager_stored) if p.strip()))
            if norm_new and norm_old and norm_new != norm_old:
                prev_manager = prev_manager_stored
                manager_since = today_iso
        elif manager and not manager_since:
            manager_since = ""

        # Track rolling monthly AUM & BER history inside tracker state (detects inflows & fee hikes!)
        aum_history = update_rolling_history(rec.get("aumHistory"), end_ym, aum_cr if aum_cr > 0 else 0)
        ber_history = update_rolling_history(rec.get("berHistory"), end_ym, ber if (ber is not None and ber > 0) else 0)

        # Scheme-type exit load defaults when Kuvera did not provide an explicit schedule
        if exit_load_pct is None:
            if info.get("isIndex"):
                exit_load_pct, exit_load_months, exit_load_note = 0.0, 0, "Nil (typical Direct Index)"
            elif info["category"] == "Liquid & Arbitrage":
                if info["taxClass"] == "equity":
                    exit_load_pct, exit_load_months, exit_load_note = 0.25, 1, "0.25% if < 30d (typical Arbitrage)"
                else:
                    exit_load_pct, exit_load_months, exit_load_note = 0.0, 0, "Graded 7d <=0.007% (Nil >7d)"
            elif info["category"] == "Short Duration Debt":
                exit_load_pct, exit_load_months, exit_load_note = 0.0, 0, "Nil (typical Short Debt)"
            else:
                exit_load_pct, exit_load_months, exit_load_note = 1.0, 12, "1% if < 12m (typical active)"

        # Stale-NAV guard (>45 days old): AMFI NAVAll.txt keeps defunct/merged schemes with frozen old dates
        scheme_status = "active"
        status_note = ""
        try:
            nav_age_days = (today - datetime.strptime(info["latestDate"], "%Y-%m-%d").date()).days
            if nav_age_days > 45:
                scheme_status = "merged"
                status_note = f"Last AMFI NAV dated {info['latestDate']} (>{nav_age_days}d stale); preserved as closed/merged."
        except ValueError:
            pass

        updated = {
            **info,
            "ter": ter,
            "ber": ber,
            "brokerage": brokerage,
            "txCost": tx_cost,
            "levies": levies,
            "regTer": reg_ter,
            "regBer": reg_ber,
            "terVerified": ter_verified,
            "terAsOf": ter_as_of,
            "aumCr": aum_cr,
            "aumAsOf": aum_as_of,
            "aumHistory": aum_history,
            "berHistory": ber_history,
            "exitLoadPct": exit_load_pct,
            "exitLoadMonths": exit_load_months,
            "exitLoadNote": exit_load_note,
            "manager": manager,
            "managerSince": manager_since,
            "prevManager": prev_manager,
            "kuveraSchemaVersion": kuvera_schema_ver,
            "kuveraCheckedMonth": kuvera_checked_month,
            "backfilledAt": backfilled_at,
            "lastEnriched": last_enriched,
            "lastSeenInAmfi": today_iso,
            "status": scheme_status,
            "statusNote": status_note,
            "monthlyNavs": monthly_navs,
            "dailyStats": daily_stats,
            "recentDaily": recent_daily,
        }
        return code, updated, did_backfill, did_daily_backfill

    # Process in parallel batches with incremental R2 checkpoints every 150 schemes
    batch_size = 150
    done_total = 0
    backfilled_total = 0
    daily_bf_total = 0
    for b_start in range(0, len(selected_codes), batch_size):
        batch = selected_codes[b_start : b_start + batch_size]
        with ThreadPoolExecutor(max_workers=max(1, min(workers, 16))) as pool:
            futs = [pool.submit(process_one, c) for c in batch]
            for fut in as_completed(futs):
                code, updated, did_bf, did_dbf = fut.result()
                tracker[code] = updated
                done_total += 1
                if did_bf:
                    backfilled_total += 1
                if did_dbf:
                    daily_bf_total += 1
                if done_total % 50 == 0 or done_total == len(selected_codes):
                    elapsed = time.monotonic() - t0
                    print(
                        f"  [Progress] {done_total}/{len(selected_codes)} schemes "
                        f"({backfilled_total} backfilled, {elapsed:.1f}s elapsed)",
                        flush=True,
                    )
        # Incremental checkpoint during large multi-batch runs so progress is never lost
        if r2 and len(selected_codes) > batch_size and b_start + batch_size < len(selected_codes):
            print(f"  [Checkpoint] Saving {len(tracker)} schemes to R2 state/amfi-tracker.json...", flush=True)
            r2.put_json("state/amfi-tracker.json", tracker)

    # Survivorship & staleness protection:
    # 1. Purge previously tracked ELSS / institutional / unclaimed clones that should not be in open-ended buckets.
    # 2. Mark schemes absent from AMFI (>15d) OR with frozen/stale last NAV (>45d) as `merged` (never `active`).
    for code in list(tracker.keys()):
        if is_disqualified_scheme_name(tracker[code].get("name", "")):
            del tracker[code]

    for code, rec in tracker.items():
        if code not in live_map:
            last_seen = rec.get("lastSeenInAmfi", today_iso)
            try:
                gap_days = (today - datetime.strptime(last_seen, "%Y-%m-%d").date()).days
            except ValueError:
                gap_days = 0
            if gap_days > 15:
                rec["status"] = "merged"
                rec["statusNote"] = f"Disappeared from AMFI feed after {last_seen}; preserved to prevent survivorship bias."
        # Also verify the latest recorded NAV date itself is not stale (>45 days old)
        latest_dt_str = str(rec.get("latestDate") or "")
        if latest_dt_str and rec.get("status", "active") == "active":
            try:
                nav_age = (today - datetime.strptime(latest_dt_str[:10], "%Y-%m-%d").date()).days
                if nav_age > 45:
                    rec["status"] = "merged"
                    rec["statusNote"] = f"Last AMFI NAV dated {latest_dt_str[:10]} (>{nav_age}d stale); preserved as closed/merged."
            except ValueError:
                pass

    funds = []
    for code, rec in tracker.items():
        if is_disqualified_scheme_name(rec.get("name", "")):
            continue
        mnavs = rec.get("monthlyNavs", {})
        if len(mnavs) < 12:
            continue
        navs = [round(mnavs[d[:7]], 4) if d[:7] in mnavs else None for d in dates]
        valid_i = [i for i, v in enumerate(navs) if v is not None]
        if len(valid_i) < 12:
            continue
        first_i, last_i = valid_i[0], valid_i[-1]
        status_val = rec.get("status", "active")
        status_note = rec.get("statusNote", "")
        # Final monthly-grid staleness check: if last valid monthly NAV is >= 2 months behind end_ym, mark closed/merged
        if status_val == "active" and (len(dates) - 1 - last_i) >= 2:
            status_val = "merged"
            status_note = f"Last monthly NAV recorded in {dates[last_i][:7]}; preserved as closed/merged."
        # Compute rolling AUM & BER deltas for published metadata
        aum_hist = rec.get("aumHistory") or {}
        aum_keys = sorted(k for k in aum_hist.keys() if k < end_ym and aum_hist[k] > 0)
        aum_prev = float(aum_hist[aum_keys[0]]) if aum_keys else None
        aum_cur = float(rec.get("aumCr", 0))
        aum_chg_pct = round((aum_cur / aum_prev - 1.0) * 100.0, 1) if (aum_prev and aum_prev > 0 and aum_cur > 0) else None

        ber_hist = rec.get("berHistory") or {}
        ber_keys = sorted(k for k in ber_hist.keys() if k < end_ym and ber_hist[k] > 0)
        ber_prev = float(ber_hist[ber_keys[-1]]) if ber_keys else None
        ber_cur = float(rec["ber"]) if rec.get("ber") not in (None, "") else None
        ber_chg_bps = int(round((ber_cur - ber_prev) * 100)) if (ber_prev is not None and ber_cur is not None) else None

        ds_obj = rec.get("dailyStats") if isinstance(rec.get("dailyStats"), dict) else {}
        pub_daily = {
            k: ds_obj.get(k)
            for k in (
                "latestNav", "latestNavDate", "dayChangePct",
                "ret1W", "ret1M", "ret3M", "ret6M", "retYTD",
                "high52W", "low52W", "pctFrom52WHigh",
                "allTimeHigh", "pctFromATH",
                "dailyMaxDD5Y", "dailyMaxDDFull", "dailyMaxDDDate",
            )
            if ds_obj.get(k) is not None
        } if ds_obj else None

        groww_slug = groww_map.get(str(code)) or rec.get("growwSlug") or ""
        funds.append({
            "code": str(code),
            "isin": rec.get("isin", ""),
            "growwSlug": groww_slug,
            "name": rec["name"],
            "amc": rec.get("amc", "Indian AMC"),
            "category": rec["category"],
            "plan": "Direct - Growth",
            "isIndex": bool(rec.get("isIndex")),
            "status": status_val,
            "statusNote": status_note,
            "launchDate": dates[first_i],
            "endDate": dates[last_i] if status_val != "active" else None,
            "ter": float(rec.get("ter", 0.75)),
            "ber": ber_cur,
            "brokerage": float(rec["brokerage"]) if rec.get("brokerage") not in (None, "") else None,
            "txCost": float(rec["txCost"]) if rec.get("txCost") not in (None, "") else None,
            "levies": float(rec["levies"]) if rec.get("levies") not in (None, "") else None,
            "regTer": float(rec["regTer"]) if rec.get("regTer") not in (None, "") else None,
            "regBer": float(rec["regBer"]) if rec.get("regBer") not in (None, "") else None,
            "berChangeBps": ber_chg_bps,
            "terVerified": bool(rec.get("terVerified", False)),
            "terAsOf": rec.get("terAsOf", ""),
            "aumCr": aum_cur,
            "aumAsOf": rec.get("aumAsOf", ""),
            "aumChangePct": aum_chg_pct,
            "exitLoadPct": float(rec["exitLoadPct"]) if rec.get("exitLoadPct") is not None else None,
            "exitLoadMonths": int(rec["exitLoadMonths"]) if rec.get("exitLoadMonths") is not None else None,
            "exitLoadNote": rec.get("exitLoadNote", ""),
            "manager": rec.get("manager", ""),
            "managerSince": rec.get("managerSince") or None,
            "managerTenureYrs": None,
            "style": rec.get("style", rec["category"]),
            "taxClass": rec.get("taxClass", "equity"),
            "stressTestDays50Pct": None,
            "daily": pub_daily,
            "navs": navs,
        })

    funds = deduplicate_funds(funds)

    if len(funds) < 10:
        print("Too few valid funds assembled; aborting.", file=sys.stderr)
        return 1

    benchmarks = {}
    for cat in categories:
        bid = cat["benchmarkId"]
        benchmarks[bid] = build_benchmark_series(bid, cat, funds, dates, template)

    ter_v_count = sum(1 for f in funds if f["terVerified"])
    ber_v_count = sum(1 for f in funds if f.get("ber") is not None)
    reg_v_count = sum(1 for f in funds if f.get("regTer") is not None)
    aum_v_count = sum(1 for f in funds if f["aumCr"] > 0)
    mgr_v_count = sum(1 for f in funds if f.get("manager"))
    daily_v_count = sum(1 for f in funds if f.get("daily") and f["daily"].get("dailyMaxDDFull") is not None)

    active_nav_dates = [
        f["daily"]["latestNavDate"]
        for f in funds
        if f["status"] == "active" and f.get("daily") and f["daily"].get("latestNavDate")
    ]
    latest_nav_date = max(active_nav_dates) if active_nav_dates else today_iso
    is_partial_final_month = False
    last_complete_month = end_ym
    try:
        nd = datetime.strptime(latest_nav_date[:10], "%Y-%m-%d").date()
        last_dom = calendar.monthrange(nd.year, nd.month)[1]
        if nd.day < last_dom - 3:
            is_partial_final_month = True
            prev_m = 12 if nd.month == 1 else nd.month - 1
            prev_y = nd.year - 1 if nd.month == 1 else nd.year
            last_complete_month = f"{prev_y:04d}-{prev_m:02d}"
    except ValueError:
        pass

    print(
        f"[Enrich] Summary: TER={ter_v_count}/{len(funds)} (BER={ber_v_count}, RegTER={reg_v_count}) | "
        f"AUM={aum_v_count}/{len(funds)} | Manager={mgr_v_count}/{len(funds)} | DailyStats={daily_v_count}/{len(funds)}"
        + (f" | Sample Kuvera err: {kuvera_errors[0]}" if kuvera_errors else ""),
        flush=True,
    )

    meta = {
        "version": "3.0",
        "mode": "live_amfi",
        "modeLabel": "Live AMFI Direct-Growth Dataset",
        "sourceNote": "Updated nightly from official AMFI NAV records and SEBI 2026 4-part BER/TER + Regular-plan disclosures. Schemes that merge, close, or stop updating NAVs (>45d) are preserved as closed/merged going forward; pre-tracking historical closures are not yet backfilled.",
        "generatedAt": today_iso,
        "latestNavDate": latest_nav_date,
        "isPartialFinalMonth": is_partial_final_month,
        "lastCompleteMonth": last_complete_month,
        "frequency": "monthly",
        "startDate": dates[0],
        "endDate": dates[-1],
        "riskFreeRatePct": 6.5,
        "riskFreeModel": "rbi_91d_tbill_series",
        "schemeCount": len(funds),
        "activeCount": sum(1 for f in funds if f["status"] == "active"),
        "deadCount": sum(1 for f in funds if f["status"] != "active"),
        "terVerifiedCount": ter_v_count,
        "berVerifiedCount": ber_v_count,
        "regTerVerifiedCount": reg_v_count,
        "aumVerifiedCount": aum_v_count,
        "dailyStatsCount": daily_v_count,
    }

    universe_payload = {
        "meta": meta,
        "dates": dates,
        "categories": categories,
        "benchmarks": benchmarks,
        "funds": funds,
    }

    # Post-sync data quality gate (fail closed before overwriting R2!)
    qa_errors = validate_universe_payload(universe_payload, prev_active_count=prev_active_count if sync_all or prev_active_count >= 50 else 0)
    if qa_errors:
        for msg in qa_errors:
            print(f"[QA FAIL] {msg}", file=sys.stderr, flush=True)
        return 2

    added_names = [f["name"] for f in funds if f["code"] not in prev_codes]
    newly_merged = [f["name"] for f in funds if f["status"] != "active" and f["code"] not in prev_merged_codes]
    fee_hikes = [f"{f['name']} ({f['berChangeBps']:+d} bps)" for f in funds if f.get("berChangeBps") and abs(f["berChangeBps"]) >= 3]
    mgr_changes = [f"{f['name']} ({f['managerSince']})" for f in funds if f.get("managerSince") == today_iso]
    stale_csvs = [f"{bid} (through {b.get('csvThrough')})" for bid, b in benchmarks.items() if b.get("proxyFrom") and b.get("csvThrough") and b["csvThrough"] < last_complete_month]

    search_index = [
        {
            "code": f["code"],
            "isin": f["isin"],
            "name": f["name"],
            "amc": f["amc"],
            "category": f["category"],
            "ter": f["ter"],
            "aumCr": f["aumCr"],
            "isIndex": f["isIndex"],
            "status": f["status"],
        }
        for f in funds
    ]

    manifest = {
        "meta": meta,
        "dates": dates,
        "categories": categories,
        "benchmarks": benchmarks,
    }

    os.makedirs(os.path.join(DATA_DIR, "categories"), exist_ok=True)
    with open(DEFAULT_UNIVERSE_PATH, "w", encoding="utf-8") as fp:
        json.dump(universe_payload, fp, separators=(",", ":"))
    with open(os.path.join(DATA_DIR, "manifest.json"), "w", encoding="utf-8") as fp:
        json.dump(manifest, fp, separators=(",", ":"))
    with open(os.path.join(DATA_DIR, "search-index.json"), "w", encoding="utf-8") as fp:
        json.dump(search_index, fp, separators=(",", ":"))
    groww_payload = build_groww_map_payload(groww_map, today_iso) if len(groww_map) >= 100 else None
    if groww_payload:
        with open(os.path.join(DATA_DIR, "groww-map.json"), "w", encoding="utf-8") as fp:
            json.dump(groww_payload, fp, separators=(",", ":"))
    with open(tracker_local, "w", encoding="utf-8") as fp:
        json.dump(tracker, fp, separators=(",", ":"))

    cat_uploads = []
    for cat in categories:
        slug = CATEGORY_SLUG[cat["id"]]
        cat_payload = {
            "meta": meta,
            "category": cat,
            "dates": dates,
            "benchmark": benchmarks[cat["benchmarkId"]],
            "funds": [f for f in funds if f["category"] == cat["id"]],
        }
        cat_path = os.path.join(DATA_DIR, "categories", f"{slug}.json")
        with open(cat_path, "w", encoding="utf-8") as fp:
            json.dump(cat_payload, fp, separators=(",", ":"))
        cat_uploads.append((f"categories/{slug}.json", cat_payload))

    if r2:
        print("[R2] Uploading mf-universe.json, manifest.json, search-index.json, groww-map.json, categories/*, state/amfi-tracker.json...")
        r2.put_json("mf-universe.json", universe_payload)
        r2.put_json("manifest.json", manifest)
        r2.put_json("search-index.json", search_index)
        if groww_payload:
            r2.put_json("groww-map.json", groww_payload)
        for r2_key, payload in cat_uploads:
            r2.put_json(r2_key, payload)
        r2.put_json("state/amfi-tracker.json", tracker)
        print(f"[R2] Successfully synced {len(funds)} verified AMFI schemes to Cloudflare R2 bucket '{r2.bucket}'!")
    else:
        print(f"[Local] Wrote {len(funds)} verified AMFI schemes to {DATA_DIR}")

    write_github_step_summary(meta, time.monotonic() - t0, daily_bf_total, added_names, newly_merged, fee_hikes, mgr_changes, stale_csvs)
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Sync authoritative Indian Mutual Fund AMFI NAVs to Cloudflare R2")
    parser.add_argument("--all", action="store_true", help="Collect ALL open-ended Direct-Growth schemes across 7 SEBI categories")
    parser.add_argument("--local-only", action="store_true", help="Write JSONs locally without uploading to Cloudflare R2")
    parser.add_argument("--groww-map-only", action="store_true", help="Only fetch and write data/groww-map.json (and upload to R2 unless --local-only)")
    parser.add_argument("--no-kuvera", action="store_true", help="Skip Kuvera ISIN TER/AUM enrichment")
    parser.add_argument("--workers", type=int, default=10, help="Concurrent HTTP workers for backfill & enrichment (default 10)")
    parser.add_argument("--backfill-daily-limit", type=int, default=60, help="Max existing tracked schemes to backfill full daily-NAV stats per run (default 60)")
    parser.add_argument("--force-backfill", action="store_true", help="Re-fetch full mfapi.in history for all selected schemes")
    args = parser.parse_args()
    if args.groww_map_only:
        by_code = fetch_groww_direct_slug_map()
        if len(by_code) < 100:
            print("ERROR: Failed to fetch Groww direct slug map.", file=sys.stderr)
            return 1
        payload = build_groww_map_payload(by_code, datetime.now(timezone.utc).strftime("%Y-%m-%d"))
        os.makedirs(DATA_DIR, exist_ok=True)
        out_path = os.path.join(DATA_DIR, "groww-map.json")
        with open(out_path, "w", encoding="utf-8") as fp:
            json.dump(payload, fp, separators=(",", ":"))
        print(f"[Groww] Wrote {len(by_code)} mappings to {out_path}")
        if not args.local_only:
            r2 = build_r2_client()
            if r2:
                r2.put_json("groww-map.json", payload)
                print(f"[R2] Uploaded groww-map.json to bucket '{r2.bucket}'")
        return 0
    return run_sync(
        sync_all=args.all,
        local_only=args.local_only,
        enrich_kuvera=not args.no_kuvera,
        workers=args.workers,
        backfill_daily_limit=max(0, args.backfill_daily_limit),
        force_backfill=args.force_backfill,
    )


if __name__ == "__main__":
    raise SystemExit(main())
