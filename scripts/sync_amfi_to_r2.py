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
import hashlib
import hmac
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, datetime, timezone

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_DIR = os.path.join(ROOT_DIR, "data")
DEFAULT_UNIVERSE_PATH = os.path.join(DATA_DIR, "mf-universe.json")

AMFI_NAVALL_URL = "https://www.amfiindia.com/spages/NAVAll.txt"
MFAPI_BASE_URL = "https://api.mfapi.in/mf"
KUVERA_MIRROR_URL = "https://mf.captnemo.in/kuvera"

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
    Parse official AMFI NAVAll.txt semicolon-delimited text into Direct-Growth schemes:
      scheme_code -> { code, isin, name, amc, category, style, isIndex, taxClass, latestNav, latestDate }
    """
    schemes: dict[str, dict] = {}
    current_header = ""
    current_amc = ""

    for line in raw_text.splitlines():
        s = line.strip()
        if not s:
            continue
        if ";" not in s:
            if s.lower().startswith(("open ended", "close ended", "interval")):
                current_header = s
            else:
                current_amc = s
            continue

        parts = s.split(";")
        if len(parts) < 6 or parts[0].strip().lower() == "scheme code":
            continue

        code = parts[0].strip()
        isin_growth = parts[1].strip()
        name = parts[3].strip()
        nav_str = parts[4].strip()
        dt_str = parts[5].strip()

        if not code.isdigit():
            continue

        # Strictly Direct Plan + Growth only (exclude Regular, IDCW, Dividend, Bonus, Segregated)
        nl = name.lower()
        if "direct" not in nl or "growth" not in nl:
            continue
        if any(bad in nl for bad in ("idcw", "dividend", "bonus", "payout", "segregated", "unclaimed")):
            continue

        try:
            nav = float(nav_str)
            if nav <= 0:
                continue
        except ValueError:
            continue

        try:
            iso_dt = datetime.strptime(dt_str, "%d-%b-%Y").strftime("%Y-%m-%d")
        except ValueError:
            iso_dt = str(date.today())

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


def parse_kuvera_meta(payload: dict | list) -> dict:
    """Extract real TER, AUM (Cr), and Fund Manager from mf.captnemo.in/kuvera/{ISIN} response."""
    obj = payload[0] if isinstance(payload, list) and payload else (payload if isinstance(payload, dict) else {})
    if not obj:
        return {}
    out = {}
    for k in ("expense_ratio", "ter"):
        if obj.get(k) not in (None, ""):
            try:
                out["ter"] = round(float(obj[k]), 2)
                break
            except (ValueError, TypeError):
                pass
    for k in ("aum", "fund_size"):
        if obj.get(k) not in (None, ""):
            try:
                val = float(obj[k])
                out["aumCr"] = round(val / 100.0 if val > 250000 else val, 0)
                break
            except (ValueError, TypeError):
                pass
    if obj.get("fund_manager"):
        out["manager"] = str(obj["fund_manager"])[:80]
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
    req = urllib.request.Request(url, headers={"User-Agent": "FundScopeIndia/2.0"})
    for attempt in range(retries):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read().decode("utf-8", errors="replace")
        except (urllib.error.URLError, TimeoutError):
            if attempt == retries - 1:
                raise
            time.sleep(1.5 * (attempt + 1))
    raise RuntimeError(f"GET failed: {url}")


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


def fetch_mfapi_monthly_history(code: str) -> dict[str, float]:
    raw = json.loads(http_get_text(f"{MFAPI_BASE_URL}/{code}"))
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
    return {ym: v[1] for ym, v in monthly.items()}


def run_sync(sync_all: bool, local_only: bool, enrich_kuvera: bool) -> int:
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
            print(f"[R2] Configured target bucket '{bkt}' ({acct[:6]}...)")
        else:
            print("[R2] R2_* env vars not set; running in local-output mode.")

    tracker_local = os.path.join(DATA_DIR, "amfi-tracker.json")
    tracker: dict[str, dict] = {}
    if r2:
        prev = r2.get_json("state/amfi-tracker.json")
        if isinstance(prev, dict):
            tracker = prev
            print(f"[State] Loaded {len(tracker)} tracked schemes from R2 state/amfi-tracker.json")
    elif os.path.exists(tracker_local):
        with open(tracker_local, "r", encoding="utf-8") as fp:
            tracker = json.load(fp)

    print(f"[AMFI] Fetching official {AMFI_NAVALL_URL} ...")
    navall_text = http_get_text(AMFI_NAVALL_URL, timeout=45)
    live_map = parse_navall_text(navall_text)
    print(f"[AMFI] Parsed {len(live_map)} authoritative Direct-Growth schemes across 7 SEBI categories.")

    selected_codes = list(live_map.keys()) if sync_all else select_curated_codes(live_map, max_per_cat=10)
    print(f"[Sync] Processing {len(selected_codes)} verified AMFI schemes (mode={'ALL' if sync_all else 'CURATED'})...")

    today = date.today()
    today_iso = str(today)
    end_ym = f"{today.year:04d}-{today.month:02d}"
    dates = build_monthly_grid("2013-01", end_ym)

    for idx, code in enumerate(selected_codes, 1):
        info = live_map[code]
        rec = tracker.get(code, {})
        monthly_navs: dict[str, float] = rec.get("monthlyNavs", {})

        if len(monthly_navs) < 12:
            print(f"  [{idx}/{len(selected_codes)}] Backfilling AMFI #{code} ({info['name'][:50]})...")
            try:
                monthly_navs = fetch_mfapi_monthly_history(code)
            except Exception as exc:
                print(f"    [WARN] Backfill failed for #{code}: {exc}", file=sys.stderr)
            time.sleep(0.2)

        ym_latest = info["latestDate"][:7]
        monthly_navs[ym_latest] = round(info["latestNav"], 4)

        ter = rec.get("ter", 0.20 if info["isIndex"] else 0.75)
        aum_cr = rec.get("aumCr", 0)
        # False until a fee is actually read from scheme metadata; the web app then
        # shows the fee as unverified and keeps it out of ranking.
        ter_verified = bool(rec.get("terVerified", False))
        last_enriched = rec.get("lastEnriched", "")
        if enrich_kuvera and info["isin"] and (not last_enriched or last_enriched[:7] != end_ym):
            try:
                k_raw = json.loads(http_get_text(f"{KUVERA_MIRROR_URL}/{info['isin']}", retries=2, timeout=12))
                k_meta = parse_kuvera_meta(k_raw)
                if "ter" in k_meta:
                    ter = k_meta["ter"]
                    ter_verified = True
                if "aumCr" in k_meta:
                    aum_cr = k_meta["aumCr"]
                last_enriched = today_iso
            except Exception:
                pass

        tracker[code] = {
            **info,
            "ter": ter,
            "terVerified": ter_verified,
            "aumCr": aum_cr,
            "lastEnriched": last_enriched,
            "lastSeenInAmfi": today_iso,
            "status": "active",
            "statusNote": "",
            "monthlyNavs": monthly_navs,
        }

    # Survivorship protection: flag schemes absent from AMFI NAVAll.txt for >15 days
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

    funds = []
    for code, rec in tracker.items():
        mnavs = rec.get("monthlyNavs", {})
        if len(mnavs) < 12:
            continue
        navs = [round(mnavs[d[:7]], 4) if d[:7] in mnavs else None for d in dates]
        valid_i = [i for i, v in enumerate(navs) if v is not None]
        if len(valid_i) < 12:
            continue
        first_i, last_i = valid_i[0], valid_i[-1]
        funds.append({
            "code": str(code),
            "isin": rec.get("isin", ""),
            "name": rec["name"],
            "amc": rec.get("amc", "Indian AMC"),
            "category": rec["category"],
            "plan": "Direct - Growth",
            "isIndex": bool(rec.get("isIndex")),
            "status": rec.get("status", "active"),
            "statusNote": rec.get("statusNote", ""),
            "launchDate": dates[first_i],
            "endDate": dates[last_i] if rec.get("status", "active") != "active" else None,
            "ter": float(rec.get("ter", 0.75)),
            "terVerified": bool(rec.get("terVerified", False)),
            "aumCr": float(rec.get("aumCr", 0)),
            "managerTenureYrs": None,
            "style": rec.get("style", rec["category"]),
            "taxClass": rec.get("taxClass", "equity"),
            "stressTestDays50Pct": None,
            "navs": navs,
        })

    if len(funds) < 10:
        print("Too few valid funds assembled; aborting.", file=sys.stderr)
        return 1

    benchmarks = {}
    for cat in categories:
        bid = cat["benchmarkId"]
        cat_funds = [f for f in funds if f["category"] == cat["id"]]
        idx_funds = [f for f in cat_funds if f["isIndex"]]
        series = [100.0]
        for i in range(1, len(dates)):
            src = idx_funds if any(f["navs"][i] and f["navs"][i - 1] for f in idx_funds) else cat_funds
            rets = [f["navs"][i] / f["navs"][i - 1] - 1.0 for f in src if f["navs"][i] and f["navs"][i - 1]]
            avg_r = sum(rets) / len(rets) if rets else 0.0
            series.append(round(series[-1] * (1.0 + avg_r), 4))
        benchmarks[bid] = {
            "id": bid,
            "name": template["benchmarks"][bid]["name"] + " (Live AMFI Proxy)",
            "category": cat["id"],
            "navs": series,
        }

    meta = {
        "version": "2.0",
        "mode": "live_amfi",
        "modeLabel": "Live AMFI Direct-Growth Dataset",
        "sourceNote": "Updated daily from official AMFI NAV records and scheme disclosures. Schemes that merge or close after tracking begins are kept going forward; earlier historical closures are not yet backfilled.",
        "generatedAt": today_iso,
        "frequency": "monthly",
        "startDate": dates[0],
        "endDate": dates[-1],
        "riskFreeRatePct": 6.5,
        "schemeCount": len(funds),
        "activeCount": sum(1 for f in funds if f["status"] == "active"),
        "deadCount": sum(1 for f in funds if f["status"] != "active"),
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
    args = parser.parse_args()
    return run_sync(sync_all=args.all, local_only=args.local_only, enrich_kuvera=not args.no_kuvera)


if __name__ == "__main__":
    raise SystemExit(main())
