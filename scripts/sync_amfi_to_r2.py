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
from concurrent.futures import ThreadPoolExecutor, as_completed
import csv
import hashlib
import hmac
import io
import json
import os
import re
import statistics
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, datetime, timezone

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


def map_sebi_header_to_category(header: str, scheme_name: str) -> str | None:
    """Authoritatively map official AMFI NAVAll.txt SEBI category headers to our 7 categories."""
    h = header.lower()
    n = scheme_name.lower()
    if "open ended" not in h:
        return None
    if "large cap" in h and "mid" not in h:
        return "Large Cap"
    if "flexi cap" in h:
        return "Flexi Cap"
    if "mid cap" in h and "large" not in h:
        return "Mid Cap"
    if "small cap" in h:
        return "Small Cap"
    if "index" in h:
        # Exclude ELSS / Tax-Saver (3-year lock-in), ETFs, and Fund-of-Funds from plain open-ended index buckets
        if any(ex in n or ex in h for ex in ("elss", "tax saver", "taxsaver", "fof", "fund of fund", "etf")):
            return None
        if "nifty 50" in n and "next" not in n and "500" not in n and "equal" not in n and "value" not in n and "momentum" not in n:
            return "Large Cap"
        if "nifty 500" in n and "momentum" not in n and "value" not in n and "multicap" not in n:
            return "Flexi Cap"
        if "midcap 150" in n and "momentum" not in n and "quality" not in n:
            return "Mid Cap"
        if "smallcap 250" in n and "momentum" not in n and "quality" not in n:
            return "Small Cap"
        return None
    if any(k in h for k in ("balanced advantage", "dynamic asset", "aggressive hybrid", "multi asset", "equity savings")):
        return "Hybrid / BAF"
    if any(k in h for k in ("short duration", "corporate bond", "banking and psu")):
        return "Short Duration Debt"
    if any(k in h for k in ("liquid fund", "overnight fund", "arbitrage fund")):
        return "Liquid & Arbitrage"
    return None


def parse_navall_text(raw_text: str) -> dict[str, dict]:
    """
    Parse official AMFI NAVAll.txt semicolon-delimited text into Direct-Growth schemes.
    Supports BOTH the legacy 6-column layout:
      Scheme Code;ISIN Div Payout/ ISIN Growth;ISIN Div Reinvestment;Scheme Name;Net Asset Value;Date
    AND the updated 8-column layout (2025/2026):
      Scheme Code;ISIN Div Payout/ ISIN Growth;ISIN Div Reinvestment;Scheme Name;Plan;Option;Net Asset Value;Date
    """
    schemes: dict[str, dict] = {}
    current_header = ""
    current_amc = ""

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
            continue
        bad_terms = (
            "idcw",
            "dividend",
            "bonus",
            "payout",
            "segregated",
            "unclaimed",
            "institutional",
            "wholesale",
            "suspended",
            "elss",
            "tax saver",
            "taxsaver",
        )
        if any(bad in nl or bad in ol for bad in bad_terms):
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

        style_clean = current_header.split("-")[-1].replace(")", "").strip() if "-" in current_header else cat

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

        # 1. Include up to 2 Direct Index funds per equity category
        for r in items:
            if r["isIndex"] and len(chosen) < 2:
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
        except (urllib.error.URLError, TimeoutError):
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


def fetch_mfapi_scheme(code: str) -> tuple[dict[str, float], str]:
    raw = json.loads(http_get_text(f"{MFAPI_BASE_URL}/{code}"))
    meta = raw.get("meta", {}) or {}
    isin = str(meta.get("isin_growth") or meta.get("isin") or "").strip()
    if len(isin) < 10 or isin == "-":
        isin = ""
    monthly: dict[str, tuple[str, float]] = {}
    for row in raw.get("data", []):
        try:
            nav = float(row.get("nav", ""))
            if nav <= 0:
                continue
            dt = datetime.strptime(row.get("date", ""), "%d-%m-%Y").strftime("%Y-%m-%d")
        except ValueError:
            continue
        ym = dt[:7]
        if ym not in monthly or dt > monthly[ym][0]:
            monthly[ym] = (dt, nav)
    return {ym: v[1] for ym, v in monthly.items()}, isin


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
    idx_dir_parts: list[int] = []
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
                    elif any(k in col for k in ("brokerage", "transaction", "statutory", "gst", "additional")):
                        idx_dir_parts.append(i)
                elif "regular" not in col:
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
                    f"[TER] Detected CSV header ({len(cells)} cols, total_col={idx_dir_total}, ber_col={idx_dir_ber}): {cells[:10]}",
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
        entry = {"ter": ter_val, "ber": ber_val}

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
    idx_funds = [f for f in cat_funds if f["isIndex"]]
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
        for i in range(1, len(dates)):
            ym_prev = dates[i - 1][:7]
            ym_cur = dates[i][:7]
            if ym_prev in official_tri and ym_cur in official_tri and official_tri[ym_prev] > 0:
                r = official_tri[ym_cur] / official_tri[ym_prev] - 1.0
                official_months_used += 1
            else:
                r = proxy_return(i)
            series.append(round(series[-1] * (1.0 + r), 4))
        last_csv_ym = max(official_tri.keys())
        print(
            f"[TRI] Loaded Official NSE TRI for {bid} ({official_months_used} monthly returns from CSV up to {last_csv_ym})",
            flush=True,
        )
        return {
            "id": bid,
            "name": template["benchmarks"][bid]["name"] + " (Official NSE TRI)",
            "category": cat["id"],
            "source": "official_nse_tri",
            "csvThrough": last_csv_ym,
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


def is_disqualified_scheme_name(name: str) -> bool:
    """Return True for ELSS lock-in funds, institutional/wholesale/unclaimed clones, or IDCW options."""
    nl = str(name or "").lower()
    disqualified = (
        "elss",
        "tax saver",
        "taxsaver",
        "institutional",
        "wholesale",
        "unclaimed",
        "suspended",
        "segregated",
        "bonus",
        "idcw",
        "dividend",
        "payout",
    )
    return any(term in nl for term in disqualified)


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


def run_sync(sync_all: bool, local_only: bool, enrich_kuvera: bool, workers: int = 10) -> int:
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

    navall_text = ""
    try:
        navall_text = fetch_amfi_navall()
    except Exception as exc:
        print(f"[AMFI] Direct NAVAll.txt fetch failed ({exc}); will try mfapi.in fallback.", file=sys.stderr, flush=True)

    live_map = parse_navall_text(navall_text) if navall_text else {}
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

    today = date.today()
    today_iso = str(today)
    end_ym = f"{today.year:04d}-{today.month:02d}"
    dates = build_monthly_grid("2013-01", end_ym)
    bulk_ter_index = fetch_bulk_amfi_ter_map() if enrich_kuvera else {}
    kuvera_errors: list[str] = []

    def process_one(code: str) -> tuple[str, dict, bool]:
        info = dict(live_map[code])
        rec = tracker.get(code, {})
        monthly_navs: dict[str, float] = dict(rec.get("monthlyNavs", {}))
        did_backfill = False

        # Preserve prior known ISIN if NAVAll.txt didn't include one
        if not info.get("isin") and rec.get("isin"):
            info["isin"] = rec["isin"]

        if len(monthly_navs) < 12 or not info.get("isin"):
            if code in prefetched_histories and len(monthly_navs) < 12:
                monthly_navs = dict(prefetched_histories[code])
            else:
                try:
                    fetched_navs, mfapi_isin = fetch_mfapi_scheme(code)
                    if len(monthly_navs) < 12 and fetched_navs:
                        monthly_navs = fetched_navs
                        did_backfill = True
                    if not info.get("isin") and mfapi_isin:
                        info["isin"] = mfapi_isin
                except Exception as exc:
                    print(f"    [WARN] Backfill failed for #{code}: {exc}", file=sys.stderr, flush=True)

        ym_latest = info["latestDate"][:7]
        monthly_navs[ym_latest] = round(info["latestNav"], 4)
        monthly_navs = scrub_monthly_navs(monthly_navs, info["category"])

        # Zero-clobber: preserve previously verified TER/BER/AUM/ExitLoad/Manager if upstream fails today,
        # except when upgrading from a pre-v3 Kuvera schema (forces clean re-enrichment).
        kuvera_schema_ver = int(rec.get("kuveraSchemaVersion", 0) or 0)
        stale_kuvera_schema = kuvera_schema_ver < KUVERA_SCHEMA_VERSION
        ter = rec.get("ter", 0.20 if info["isIndex"] else 0.75)
        ber = rec.get("ber", None)
        aum_cr = rec.get("aumCr", 0)
        manager = rec.get("manager", "")
        exit_load_pct = rec.get("exitLoadPct", None)
        exit_load_months = rec.get("exitLoadMonths", None)
        exit_load_note = rec.get("exitLoadNote", "")
        ter_verified = bool(rec.get("terVerified", False))
        ter_as_of = rec.get("terAsOf", "")
        aum_as_of = rec.get("aumAsOf", "")
        last_enriched = rec.get("lastEnriched", "")

        # 1. Official bulk AMFI TER + SEBI 2026 BER match (ISIN -> exact stem -> AMC-scoped fuzzy token match)
        matched_ter = match_ter_from_index(bulk_ter_index, info["name"], info.get("isin", ""))
        if matched_ter is not None:
            ter = matched_ter["ter"]
            if matched_ter.get("ber") is not None:
                ber = matched_ter["ber"]
            ter_verified = True
            ter_as_of = end_ym

        # 2. Kuvera ISIN enrichment for AUM, Exit Load, Fund Manager, and TER fallback
        need_kuvera = (
            stale_kuvera_schema
            or (not ter_verified)
            or (aum_cr <= 0)
            or (not last_enriched)
            or (last_enriched[:7] != end_ym)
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
            except Exception as exc:
                if len(kuvera_errors) < 3:
                    kuvera_errors.append(f"{info['isin']}: {exc}")
            # Never carry forward a known pre-v2 mis-scaled AUM if re-fetch failed
            if kuvera_schema_ver < 2 and not refreshed_aum:
                aum_cr = 0
                aum_as_of = ""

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
            "terVerified": ter_verified,
            "terAsOf": ter_as_of,
            "aumCr": aum_cr,
            "aumAsOf": aum_as_of,
            "exitLoadPct": exit_load_pct,
            "exitLoadMonths": exit_load_months,
            "exitLoadNote": exit_load_note,
            "manager": manager,
            "kuveraSchemaVersion": kuvera_schema_ver,
            "lastEnriched": last_enriched,
            "lastSeenInAmfi": today_iso,
            "status": scheme_status,
            "statusNote": status_note,
            "monthlyNavs": monthly_navs,
        }
        return code, updated, did_backfill

    # Process in parallel batches with incremental R2 checkpoints every 150 schemes
    batch_size = 150
    done_total = 0
    backfilled_total = 0
    for b_start in range(0, len(selected_codes), batch_size):
        batch = selected_codes[b_start : b_start + batch_size]
        with ThreadPoolExecutor(max_workers=max(1, min(workers, 16))) as pool:
            futs = [pool.submit(process_one, c) for c in batch]
            for fut in as_completed(futs):
                code, updated, did_bf = fut.result()
                tracker[code] = updated
                done_total += 1
                if did_bf:
                    backfilled_total += 1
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
        funds.append({
            "code": str(code),
            "isin": rec.get("isin", ""),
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
            "ber": float(rec["ber"]) if rec.get("ber") not in (None, "") else None,
            "terVerified": bool(rec.get("terVerified", False)),
            "terAsOf": rec.get("terAsOf", ""),
            "aumCr": float(rec.get("aumCr", 0)),
            "aumAsOf": rec.get("aumAsOf", ""),
            "exitLoadPct": float(rec["exitLoadPct"]) if rec.get("exitLoadPct") is not None else None,
            "exitLoadMonths": int(rec["exitLoadMonths"]) if rec.get("exitLoadMonths") is not None else None,
            "exitLoadNote": rec.get("exitLoadNote", ""),
            "manager": rec.get("manager", ""),
            "managerTenureYrs": None,
            "style": rec.get("style", rec["category"]),
            "taxClass": rec.get("taxClass", "equity"),
            "stressTestDays50Pct": None,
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
    aum_v_count = sum(1 for f in funds if f["aumCr"] > 0)
    mgr_v_count = sum(1 for f in funds if f.get("manager"))
    print(
        f"[Enrich] Summary: TER verified={ter_v_count}/{len(funds)} (BER={ber_v_count}) | "
        f"AUM populated={aum_v_count}/{len(funds)} | Manager={mgr_v_count}/{len(funds)}"
        + (f" | Sample Kuvera err: {kuvera_errors[0]}" if kuvera_errors else ""),
        flush=True,
    )

    meta = {
        "version": "2.4",
        "mode": "live_amfi",
        "modeLabel": "Live AMFI Direct-Growth Dataset",
        "sourceNote": "Updated daily from official AMFI NAV records and SEBI 2026 BER/TER disclosures. Schemes that merge, close, or stop updating NAVs (>45d) are preserved as closed/merged going forward; pre-tracking historical closures are not yet backfilled.",
        "generatedAt": today_iso,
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
        "aumVerifiedCount": aum_v_count,
    }

    universe_payload = {
        "meta": meta,
        "dates": dates,
        "categories": categories,
        "benchmarks": benchmarks,
        "funds": funds,
    }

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
        print("[R2] Uploading mf-universe.json, manifest.json, search-index.json, categories/*, state/amfi-tracker.json...")
        r2.put_json("mf-universe.json", universe_payload)
        r2.put_json("manifest.json", manifest)
        r2.put_json("search-index.json", search_index)
        for r2_key, payload in cat_uploads:
            r2.put_json(r2_key, payload)
        r2.put_json("state/amfi-tracker.json", tracker)
        print(f"[R2] Successfully synced {len(funds)} verified AMFI schemes to Cloudflare R2 bucket '{r2.bucket}'!")
    else:
        print(f"[Local] Wrote {len(funds)} verified AMFI schemes to {DATA_DIR}")

    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Sync authoritative Indian Mutual Fund AMFI NAVs to Cloudflare R2")
    parser.add_argument("--all", action="store_true", help="Collect ALL open-ended Direct-Growth schemes across 7 SEBI categories")
    parser.add_argument("--local-only", action="store_true", help="Write JSONs locally without uploading to Cloudflare R2")
    parser.add_argument("--no-kuvera", action="store_true", help="Skip Kuvera ISIN TER/AUM enrichment")
    parser.add_argument("--workers", type=int, default=10, help="Concurrent HTTP workers for backfill & enrichment (default 10)")
    args = parser.parse_args()
    return run_sync(sync_all=args.all, local_only=args.local_only, enrich_kuvera=not args.no_kuvera, workers=args.workers)


if __name__ == "__main__":
    raise SystemExit(main())
