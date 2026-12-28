#!/usr/bin/env python3
"""Autonomous 7-Workflow Equity Research Runner for GitHub Actions -> Cloudflare R2.

Executes Workflows 1..7 sequentially one at a time using:
  - Zero-auth public filings & data (`fetch_data.py`: SEC EDGAR, Screener.in, Google News RSS)
  - Google Gemini API with native Google Search Grounding (`gemini_client.py`)
  - Deterministic accounting validation, ratio computation & WF6 score/veto enforcement (`compute_ratios.py`)
  - Existing zero-dependency `R2Client` from `scripts/sync_amfi_to_r2.py`

Updates `stocks/jobs/<job_id>.json` in R2 after EVERY workflow so the FundScope
`/stocks/` UI displays real-time progress across WF1..WF7.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import sys
import tempfile
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT_DIR / "scripts"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from sync_amfi_to_r2 import R2Client  # noqa: E402
import compute_ratios  # noqa: E402
import fetch_data  # noqa: E402
from gemini_client import GeminiClient  # noqa: E402

SYSTEM_ANALYST = (
    "You are an institutional equity research analyst and forensic accountant. "
    "Return ONLY a single valid JSON object matching the requested schema—no prose outside JSON. "
    "Never fabricate numbers; use null for unavailable figures and note gaps honestly. "
    "Always verify current prices, filings, and news via Google Search grounding."
)


def utc_now() -> str:
    return dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def today_str() -> str:
    return dt.date.today().isoformat()


def build_r2_client() -> R2Client | None:
    acct = os.environ.get("R2_ACCOUNT_ID", "").strip()
    ak = os.environ.get("R2_ACCESS_KEY_ID", "").strip()
    sk = os.environ.get("R2_SECRET_ACCESS_KEY", "").strip()
    bucket = os.environ.get("R2_BUCKET_NAME", "fundscope-data").strip() or "fundscope-data"
    if not (acct and ak and sk):
        return None
    return R2Client(acct, ak, sk, bucket)


class JobTracker:
    def __init__(self, r2: R2Client | None, job_id: str, slug: str, company_name: str) -> None:
        self.r2 = r2
        self.job_id = job_id
        self.key = f"stocks/jobs/{job_id}.json" if job_id else ""
        self.current_step: str | None = None
        self.state: dict[str, Any] = {
            "job_id": job_id,
            "slug": slug,
            "company_name": company_name,
            "status": "running",
            "message": "Runner picked up job...",
            "updated_at": utc_now(),
            "steps": {f"0{i}": "pending" for i in range(1, 8)},
        }

    def update(self, step: str | None = None, step_status: str | None = None, message: str = "", status: str | None = None, error: str | None = None) -> None:
        if step and step_status:
            self.state["steps"][step] = step_status
            if step_status == "running":
                self.current_step = step
            elif step_status in {"done", "failed"} and self.current_step == step:
                self.current_step = None
        elif status == "failed" and self.current_step:
            self.state["steps"][self.current_step] = "failed"
        if message:
            self.state["message"] = message
        if status:
            self.state["status"] = status
        if error:
            self.state["error"] = error
        self.state["updated_at"] = utc_now()
        print(
            f"[JOB {self.job_id or 'local'}] {self.state['status']} | step={step or self.current_step}:{step_status} | {message}",
            flush=True,
        )
        if self.r2 and self.key:
            try:
                self.r2.put_json(self.key, self.state)
            except Exception as exc:
                print(f"WARN: Could not update job status in R2: {exc}", file=sys.stderr, flush=True)


def trim_screener_for_prompt(data: dict[str, Any]) -> dict[str, Any]:
    """Keep last 5 columns of Screener tables to preserve context window."""
    if not data or data.get("error"):
        return data
    trimmed_tables = {}
    for sec, rows in (data.get("tables") or {}).items():
        if sec not in {"profit-loss", "balance-sheet", "cash-flow", "ratios"}:
            continue
        trimmed_tables[sec] = [[r[0]] + r[-5:] if len(r) > 6 else r for r in rows]
    return {
        "source": data.get("source"),
        "basis": data.get("basis"),
        "url": data.get("url"),
        "top_ratios": data.get("top_ratios", [])[:12],
        "tables": trimmed_tables,
    }


def scale_sec_to_millions(data: dict[str, Any]) -> dict[str, Any]:
    """Scale SEC EDGAR USD figures to USD Millions and drop empty XBRL tags."""
    if not data or data.get("error"):
        return data
    scaled_stmts: dict[str, Any] = {}
    for stmt_name, fields in (data.get("statements") or {}).items():
        if not isinstance(fields, dict):
            continue
        out_fields = {}
        for key, node in fields.items():
            if not isinstance(node, dict) or not node.get("values"):
                continue
            unit = str(node.get("unit") or "")
            is_usd = unit == "USD"
            vals = {}
            for fy, val in (node.get("values") or {}).items():
                if isinstance(val, (int, float)):
                    vals[fy] = round(val / 1_000_000.0, 1) if is_usd else round(val, 2)
            interim = node.get("latest_interim")
            if isinstance(interim, dict) and isinstance(interim.get("value"), (int, float)):
                interim = {
                    "end_date": interim.get("end_date"),
                    "value": round(interim["value"] / 1_000_000.0, 1) if is_usd else round(interim["value"], 2),
                }
            out_fields[key] = {
                "unit": "USD Millions" if is_usd else unit,
                "values": vals,
                "latest_interim": interim,
            }
        scaled_stmts[stmt_name] = out_fields
    return {
        "source": data.get("source"),
        "tier": data.get("tier"),
        "entity_name": data.get("entity_name"),
        "cik": data.get("cik"),
        "url": data.get("url"),
        "unit_scale": "USD Millions",
        "statements": scaled_stmts,
    }


def has_prefetched_statements(prefetched: dict[str, Any]) -> bool:
    """Return True when Tier-1 SEC EDGAR or Tier-2 Screener already supplied 3-statement tables."""
    if not prefetched or prefetched.get("error"):
        return False
    if prefetched.get("source") == "sec_edgar":
        stmts = prefetched.get("statements") or {}
        return all(len(stmts.get(k) or {}) >= 3 for k in ("balance_sheet", "income_statement", "cash_flow"))
    if prefetched.get("source") == "screener_in":
        tbls = prefetched.get("tables") or {}
        return all(len(tbls.get(k) or []) >= 4 for k in ("balance-sheet", "profit-loss", "cash-flow"))
    return False


def upsert_r2_index(r2: R2Client, bundle: dict[str, Any]) -> None:
    slug = bundle["slug"]
    w1 = bundle.get("wf1") or {}
    w3 = bundle.get("wf3") or {}
    w5 = bundle.get("wf5") or {}
    w6 = bundle.get("wf6") or {}
    price_obj = w1.get("price_at_research") or {}
    price_val = price_obj.get("value")
    cur_sym = price_obj.get("currency", "")
    price_disp = f"{cur_sym} {price_val:,.1f}".strip() if isinstance(price_val, (int, float)) else "—"
    tp = w6.get("target_price_0_3y") or {}
    tp_base = tp.get("base_target")
    tp_cur = tp.get("currency") or cur_sym
    if isinstance(tp_base, (int, float)):
        tp_disp = f"{tp_cur} {int(round(tp_base)):,}" if abs(tp_base) >= 1000 else f"{tp_cur} {tp_base:,.1f}"
    else:
        tp_disp = ""

    entry = {
        "slug": slug,
        "company_name": w1.get("company_name") or w6.get("company_name") or slug,
        "ticker": w1.get("ticker") or w6.get("ticker") or "",
        "exchange": w1.get("primary_exchange") or "",
        "country": w1.get("country") or "",
        "sector": w1.get("sector") or "",
        "accounting_mode": w1.get("accounting_mode") or "corporate",
        "as_of_date": w6.get("as_of_date") or w1.get("as_of_date") or today_str(),
        "final_score": w6.get("final_score"),
        "action_band": w6.get("action_band") or "",
        "sentiment_3m": w3.get("overall_sentiment") or "Mixed",
        "hard_veto": bool(w5.get("hard_veto_triggered")),
        "data_confidence": w6.get("data_confidence") or "Partial",
        "market_cap_display": (w1.get("market_cap") or {}).get("display") or "—",
        "price_display": price_disp,
        "target_price_display": tp_disp.strip(),
        "target_upside_pct": tp.get("base_upside_pct"),
        "executive_verdict": w6.get("executive_verdict") or "",
    }

    existing = r2.get_json("stocks/index.json") or {"schema_version": "1.0", "reports": []}
    reports = [r for r in (existing.get("reports") or []) if r.get("slug") != slug]
    reports.append(entry)
    reports.sort(key=lambda r: (-(r.get("final_score") or 0), r.get("company_name") or ""))

    index_doc = {
        "schema_version": "1.0",
        "generated_at": utc_now(),
        "count": len(reports),
        "reports": reports,
    }
    r2.put_json("stocks/index.json", index_doc)


def run_7_workflows(
    company_name: str,
    ticker: str,
    exchange: str,
    slug: str,
    accounting_mode: str,
    job_id: str,
    dry_run: bool = False,
) -> dict[str, Any]:
    r2 = None if dry_run else build_r2_client()
    tracker = JobTracker(r2, job_id, slug, company_name)
    gemini = GeminiClient()
    today = today_str()
    win_start = (dt.date.today() - dt.timedelta(days=90)).isoformat()

    is_india = exchange.upper() in {"NSE", "BSE"} or ticker.endswith((".NS", ".BO"))
    is_us = exchange.upper() in {"US", "NYSE", "NASDAQ"}

    try:
        # ---------- WF1: Company Identification ----------
        tracker.update("01", "running", "WF1: Gathering company profile, 5Y valuation history & baseline metrics...")
        raw_india_cons = {}
        raw_india_stand = {}
        raw_sec = {}
        if is_india:
            sym = ticker.replace(".NS", "").replace(".BO", "")
            raw_india_cons = trim_screener_for_prompt(fetch_data.screener_india_fetch(sym, basis="consolidated"))
            raw_india_stand = trim_screener_for_prompt(fetch_data.screener_india_fetch(sym, basis="standalone"))
        elif is_us:
            raw_sec = fetch_data.sec_edgar_financials(ticker)

        valuation_history = fetch_data.fetch_historical_valuation(
            ticker,
            exchange=exchange,
            accounting_mode=accounting_mode,
            sec_data=raw_sec if is_us else None,
        )
        hist_summary_for_prompt = {
            "available": valuation_history.get("available"),
            "source": valuation_history.get("source"),
            "primary_multiple_name": valuation_history.get("primary_multiple_name"),
            "live_quote": valuation_history.get("live_quote"),
            "price_metrics": valuation_history.get("price_metrics"),
            "multiple_bands": valuation_history.get("multiple_bands"),
            "growth_history": valuation_history.get("growth_history"),
        }

        wf1_prompt = f"""Execute Workflow 1 (Company Identification) for:
Company: {company_name} | Ticker: {ticker} | Exchange: {exchange} | Accounting Mode: {accounting_mode} | Date: {today}

Pre-fetched structured public data (use exact verified price & 5Y medians from here when present):
{json.dumps({'india_top_ratios': raw_india_cons.get('top_ratios') if is_india else None, 'sec_entity': raw_sec.get('entity_name') if is_us else None, 'historical_valuation': hist_summary_for_prompt}, ensure_ascii=False)[:6000]}

Return ONLY valid JSON matching this exact schema:
{{
  "schema_version": "1.0",
  "as_of_date": "{today}",
  "company_name": "Official company name",
  "legal_name": "Full legal name",
  "slug": "{slug}",
  "founders": ["Founder name(s)"],
  "founded_year": 1990,
  "headquarters": "City, Country",
  "country": "Country",
  "primary_exchange": "{exchange}",
  "ticker": "{ticker}",
  "exchange_symbol": "Short symbol",
  "secondary_listings": [{{"exchange": "...", "ticker": "..."}}],
  "reporting_currency": "INR or USD or native",
  "unit_scale": "INR Crores or USD Millions",
  "accounting_mode": "{accounting_mode}",
  "sector": "Sector",
  "industry": "Industry",
  "business_summary": "2-3 sentence summary of business model and segments.",
  "price_at_research": {{"value": 0.0, "currency": "INR/USD", "date": "{today}"}},
  "market_cap": {{"value": 0, "currency": "INR/USD", "unit": "INR Crores/USD Billions", "display": "Formatted string"}},
  "latest_annual_revenue": {{"value": 0, "currency": "INR/USD", "unit": "...", "fiscal_year": "FY2026", "display": "Formatted string"}},
  "profit_margin_pct": 0.0,
  "valuation_snapshot": {{"pe_ttm": null, "pb": null, "ev_ebitda": null, "dividend_yield_pct": null, "pe_5y_median": null}},
  "data_confidence": "High or Partial",
  "sources": [{{"title": "...", "url": "https://...", "tier": 1, "accessed": "{today}"}}]
}}"""
        wf1, wf1_src = gemini.generate_json(SYSTEM_ANALYST, wf1_prompt, use_google_search=True)
        wf1.setdefault("schema_version", "1.0")
        wf1["as_of_date"] = today
        wf1["slug"] = slug
        # Backfill exact verified live price & 5Y medians if available
        pm = valuation_history.get("price_metrics") or {}
        mb = valuation_history.get("multiple_bands") or {}
        if pm.get("current_price"):
            p_obj = wf1.get("price_at_research") if isinstance(wf1.get("price_at_research"), dict) else {}
            p_obj["value"] = pm["current_price"]
            p_obj.setdefault("currency", wf1.get("reporting_currency") or ("INR" if is_india else "USD"))
            p_obj["date"] = pm.get("price_date") or today
            wf1["price_at_research"] = p_obj
        val_snap = wf1.get("valuation_snapshot") if isinstance(wf1.get("valuation_snapshot"), dict) else {}
        if (mb.get("pe") or {}).get("current") and val_snap.get("pe_ttm") is None:
            val_snap["pe_ttm"] = mb["pe"]["current"]
        if (mb.get("pe") or {}).get("median_5y"):
            val_snap["pe_5y_median"] = mb["pe"]["median_5y"]
        if (mb.get("pb") or {}).get("current") and val_snap.get("pb") is None:
            val_snap["pb"] = mb["pb"]["current"]
        if (mb.get("ev_ebitda") or {}).get("current") and val_snap.get("ev_ebitda") is None:
            val_snap["ev_ebitda"] = mb["ev_ebitda"]["current"]
        wf1["valuation_snapshot"] = val_snap
        if wf1_src and not wf1.get("sources"):
            wf1["sources"] = [{"title": s["title"], "url": s["url"], "tier": 3, "accessed": today} for s in wf1_src[:4]]
        tracker.update("01", "done", "WF1 complete.")

        # ---------- WF2: Qualitative Peers ----------
        tracker.update("02", "running", "WF2: Identifying 3–5 direct peers (qualitative business-model comparison)...")
        wf2_prompt = f"""Execute Workflow 2 (Peer Discovery) for {wf1.get('company_name')} ({wf1.get('ticker')}, {wf1.get('industry')}).
Business summary: {wf1.get('business_summary')}
STRICT RULE: Identify 3 to 5 direct peers with strictly QUALITATIVE business-model comparison (NO financial metrics or valuation ratios table).

Return ONLY valid JSON:
{{
  "schema_version": "1.0",
  "as_of_date": "{today}",
  "company_name": "{wf1.get('company_name')}",
  "ticker": "{wf1.get('ticker')}",
  "peers": [
    {{
      "name": "Peer Name",
      "ticker": "Ticker or Unlisted",
      "exchange": "Exchange or Private",
      "headquarters": "City, Country",
      "business_model_overlap": "...",
      "key_differences": "...",
      "competitive_edge_vs_subject": "...",
      "threat_level": "High or Medium or Low"
    }}
  ],
  "positioning_summary": "3-5 sentence qualitative synthesis of competitive moat and vulnerabilities over 0-3 years.",
  "sources": [{{"title": "...", "url": "https://...", "tier": 2, "accessed": "{today}"}}]
}}"""
        wf2, _ = gemini.generate_json(SYSTEM_ANALYST, wf2_prompt, use_google_search=True)
        wf2["as_of_date"] = today
        tracker.update("02", "done", "WF2 complete.")

        # ---------- WF3: 90-Day News & Sentiment ----------
        tracker.update("03", "running", "WF3: Collecting last 3 months news & market sentiment...")
        rss_news = fetch_data.google_news_rss(wf1.get("company_name") or company_name, days=90)
        wf3_prompt = f"""Execute Workflow 3 (Market News & Sentiment) for {wf1.get('company_name')} ({wf1.get('ticker')}).
STRICT 90-DAY WINDOW: ONLY include items dated between {win_start} and {today}.
Recent RSS leads (verify and supplement via Google Search):
{json.dumps((rss_news.get('items') or [])[:12], ensure_ascii=False)}

Return ONLY valid JSON:
{{
  "schema_version": "1.0",
  "as_of_date": "{today}",
  "company_name": "{wf1.get('company_name')}",
  "ticker": "{wf1.get('ticker')}",
  "window_start_date": "{win_start}",
  "window_end_date": "{today}",
  "overall_sentiment": "Positive or Negative or Mixed",
  "sentiment_summary": "2-4 sentence synthesis of 3-month market narrative.",
  "dominant_narratives": ["2-5 headline storylines widely reported in media (used by WF5 to exclude duplicates)"],
  "items": [
    {{
      "date": "YYYY-MM-DD (between {win_start} and {today})",
      "headline": "...",
      "category": "Earnings | Regulatory | Management | M&A | Product/Operations | Macro/Sector | Other",
      "sentiment": "Positive | Negative | Mixed",
      "summary": "1-2 factual sentences.",
      "source_name": "Publisher",
      "url": "https://..."
    }}
  ]
}}"""
        wf3, _ = gemini.generate_json(SYSTEM_ANALYST, wf3_prompt, use_google_search=True)
        wf3["window_start_date"] = win_start
        wf3["window_end_date"] = today
        wf3["as_of_date"] = today
        # Enforce strict 90-day date filter deterministically
        wf3["items"] = [
            it for it in (wf3.get("items") or [])
            if isinstance(it, dict) and win_start <= str(it.get("date", "")) <= today
        ]
        tracker.update("03", "done", "WF3 complete.")

        # ---------- WF4: 3-Year 3-Statement Financials ----------
        tracker.update("04", "running", "WF4: Extracting 3-year 3-statement financials & running deterministic math validator...")
        prefetched_fin = raw_india_cons if is_india else (scale_sec_to_millions(raw_sec) if is_us else {})
        prefetched_stand = raw_india_stand if is_india else {}
        use_wf4_search = not has_prefetched_statements(prefetched_fin)
        wf4_unit_scale = prefetched_fin.get("unit_scale") or wf1.get("unit_scale")
        wf4_prompt = f"""Execute Workflow 4 (3-Year 3-Statement Financials) for {wf1.get('company_name')} ({wf1.get('ticker')}).
Accounting mode: {wf1.get('accounting_mode', accounting_mode)} | Reporting Currency: {wf1.get('reporting_currency')} | Unit Scale: {wf4_unit_scale}.
Use CONSOLIDATED statements first. Record capex, interest_expense, depreciation_amortization as POSITIVE magnitudes. Use null (never guess) if missing.
Include the 3 latest completed fiscal years (oldest to newest) plus latest_interim_period if a newer balance sheet exists in the pre-fetched data.
If accounting_mode is bank_nbfc/insurance/reit, populate sector_metrics (e.g. nim_pct, gnpa_pct, nnpa_pct, car_pct, pcr_pct).
IMPORTANT: Keep all monetary values strictly in {wf4_unit_scale}. Use exact figures from the pre-fetched official data below without re-scaling.

Pre-fetched official/structured financial data:
Consolidated/SEC: {json.dumps(prefetched_fin, ensure_ascii=False)[:14000]}
Standalone (for divergence comparison if available): {json.dumps(prefetched_stand, ensure_ascii=False)[:5000]}

Return ONLY valid JSON:
{{
  "schema_version": "1.0",
  "as_of_date": "{today}",
  "company_name": "{wf1.get('company_name')}",
  "ticker": "{wf1.get('ticker')}",
  "accounting_mode": "{wf1.get('accounting_mode', accounting_mode)}",
  "basis": "Consolidated",
  "reporting_currency": "{wf1.get('reporting_currency')}",
  "unit_scale": "{wf4_unit_scale}",
  "fiscal_years": ["FY2023", "FY2024", "FY2025"],
  "latest_interim_period": null,
  "statements": {{
    "balance_sheet": {{
      "total_assets": {{"label": "Total Assets", "values": {{}}}},
      "total_liabilities": {{"label": "Total Liabilities", "values": {{}}}},
      "total_equity": {{"label": "Total Shareholders' Equity", "values": {{}}}},
      "cash_and_equivalents": {{"label": "Cash & Short-Term Investments", "values": {{}}}},
      "accounts_receivable": {{"label": "Trade Receivables", "values": {{}}}},
      "inventory": {{"label": "Inventories", "values": {{}}}},
      "ppe_net": {{"label": "Fixed Assets / PP&E (Net)", "values": {{}}}},
      "cwip": {{"label": "Capital Work-in-Progress (CWIP)", "values": {{}}}},
      "goodwill_and_intangibles": {{"label": "Goodwill & Intangibles", "values": {{}}}},
      "total_debt": {{"label": "Total Borrowings / Debt", "values": {{}}}},
      "retained_earnings": {{"label": "Reserves & Retained Earnings", "values": {{}}}}
    }},
    "income_statement": {{
      "revenue": {{"label": "Revenue from Operations", "values": {{}}}},
      "ebitda": {{"label": "Operating Profit (EBITDA)", "values": {{}}}},
      "depreciation_amortization": {{"label": "Depreciation & Amortization", "values": {{}}}},
      "operating_income": {{"label": "Operating Income (EBIT)", "values": {{}}}},
      "other_income": {{"label": "Other Income", "values": {{}}}},
      "interest_expense": {{"label": "Finance Cost / Interest", "values": {{}}}},
      "pretax_income": {{"label": "Profit Before Tax", "values": {{}}}},
      "tax_expense": {{"label": "Income Tax Expense", "values": {{}}}},
      "net_income": {{"label": "Net Profit (PAT)", "values": {{}}}},
      "diluted_eps": {{"label": "Diluted EPS", "values": {{}}}}
    }},
    "cash_flow": {{
      "operating_cash_flow": {{"label": "Operating Cash Flow (OCF)", "values": {{}}}},
      "capex": {{"label": "Capital Expenditure (positive)", "values": {{}}}},
      "free_cash_flow": {{"label": "Free Cash Flow", "values": {{}}}},
      "investing_cash_flow": {{"label": "Cash Flow from Investing", "values": {{}}}},
      "financing_cash_flow": {{"label": "Cash Flow from Financing", "values": {{}}}}
    }},
    "sector_metrics": {{}},
    "standalone_comparison": {{"available": false, "fiscal_year": null, "consolidated": {{}}, "standalone": {{}}}},
    "footnote_highlights": [{{"note_ref": "...", "topic": "...", "figures": "...", "detail": "..."}}]
  }},
  "positive_points": [{{"title": "...", "detail": "...", "evidence": "Exact line items, numbers & years"}}],
  "negative_points": [{{"title": "...", "detail": "...", "evidence": "Exact line items, numbers & years"}}],
  "data_confidence": "High or Partial",
  "data_gaps": [],
  "sources": [{{"title": "...", "url": "https://...", "tier": 1, "filing_type": "Annual Report / 10-K / Screener", "accessed": "{today}"}}]
}}"""
        wf4, _ = gemini.generate_json(
            SYSTEM_ANALYST,
            wf4_prompt,
            use_google_search=use_wf4_search,
            timeout=180,
        )
        wf4["as_of_date"] = today

        # Deterministic ratio validation via compute_ratios.py
        with tempfile.TemporaryDirectory() as tmp:
            tdir = Path(tmp)
            (tdir / "01-identify.json").write_text(json.dumps(wf1, indent=2), encoding="utf-8")
            (tdir / "04-financials.json").write_text(json.dumps(wf4, indent=2), encoding="utf-8")
            compute_ratios.compute_financial_metrics(tdir)
            wf4b = json.loads((tdir / "04b-computed-metrics.json").read_text(encoding="utf-8"))
            tracker.update("04", "done", "WF4 & deterministic ratio validation complete.")

            # ---------- WF5: Forensic Deep Dive ----------
            tracker.update("05", "running", "WF5: Running 3-gate under-reported statement forensic deep dive...")
            wf5_prompt = f"""Execute Workflow 5 (Under-Reported Statement-Grounded Deep Dive) for {wf1.get('company_name')} ({wf1.get('ticker')}).
STRICT 3-GATE FILTER:
1. Grounded 100% in the 3-year financial statements, standalone divergence, computed ratios, or filing footnotes.
2. Materiality quantified (% of Equity, Revenue, OCF, or Assets) + 0-3 year impact.
3. NON-DUPLICATE of WF4 positives/negatives AND verified via Google Search to be NOT widely reported in WF3 dominant narratives.
List skipped WF4/WF3 topics in exclusion_ledger.
Set hard_veto_triggered=true ONLY for severe solvency cliff, persistent cash-flow hallucination, qualified audit, or severe governance leakage.

WF3 Dominant Narratives (EXCLUDE): {json.dumps(wf3.get('dominant_narratives', []), ensure_ascii=False)}
WF4 Positives & Negatives (EXCLUDE): {json.dumps({'pos': wf4.get('positive_points'), 'neg': wf4.get('negative_points')}, ensure_ascii=False)}
Deterministic Computed Metrics & Leads: {json.dumps(wf4b, ensure_ascii=False)[:10000]}
Footnote Highlights: {json.dumps((wf4.get('statements') or {}).get('footnote_highlights', []), ensure_ascii=False)}

Return ONLY valid JSON:
{{
  "schema_version": "1.0",
  "as_of_date": "{today}",
  "company_name": "{wf1.get('company_name')}",
  "ticker": "{wf1.get('ticker')}",
  "accounting_mode": "{wf4.get('accounting_mode', accounting_mode)}",
  "hard_veto_triggered": false,
  "hard_veto_reason": null,
  "findings": [
    {{
      "id": "F1",
      "title": "...",
      "polarity": "Red Flag | Yellow Watch | Hidden Strength",
      "severity": "Critical | High | Medium | Low",
      "category": "...",
      "statement_grounding": {{"statements": ["Balance Sheet"], "line_items": ["..."], "fiscal_years": ["..."], "exact_figures": "..."}},
      "materiality": {{"metric": "% of Equity/Revenue/Assets", "value_pct": 0.0, "horizon_0_3y_impact": "..."}},
      "novelty_verification": {{"not_in_wf4_confirmed": true, "web_search_query": "...", "open_web_coverage": "None | Sparse | Mentioned only in filing footnotes", "why_under_reported": "..."}},
      "analysis": "..."
    }}
  ],
  "exclusion_ledger": [{{"topic": "...", "excluded_because": "Covered in WF4 | Widely reported in WF3/media", "reference": "..."}}],
  "forensic_summary": "2-4 sentence forensic synthesis."
}}"""
            wf5, _ = gemini.generate_json(SYSTEM_ANALYST, wf5_prompt, use_google_search=True)
            wf5["as_of_date"] = today
            (tdir / "05-forensic.json").write_text(json.dumps(wf5, indent=2), encoding="utf-8")
            tracker.update("05", "done", "WF5 forensic deep dive complete.")

            # ---------- WF6: 0-3 Year Investment Grade & Target Price Bridge ----------
            tracker.update("06", "running", "WF6: Calculating 0–3 year investment grade, target price bridge & guardrails...")
            eff_mode = wf4.get("accounting_mode") or accounting_mode
            if eff_mode in {"bank_nbfc", "insurance"}:
                val_guidance = "Use Forward Book Value per Share (BVPS) × Exit P/B multiple (anchored to 5Y P/B p25/median/p75 and historical BVPS CAGR)."
            elif eff_mode == "reit":
                val_guidance = "Use Forward NDCF/FFO per Unit ÷ Exit Distribution Yield %."
            else:
                val_guidance = "Use Forward Normalized EPS × Exit P/E multiple (normalize out one-offs; if net income is negative/cyclical, use EV/EBITDA or Sales/Share × P/S). Anchor exit multiples to 5Y P/E p25 (Bear), blended toward 5Y median (Base, never assuming aggressive multiple inflation above 5Y median), and 5Y median–p75 (Bull)."

            wf6_prompt = f"""Execute Workflow 6 (Investment Grade 1–10 AND 0–3 Year Target Price Valuation Bridge) for {wf1.get('company_name')} ({wf1.get('ticker')}).
Weights (fixed):
- financial_health: 25%
- forensic_quality: 25%
- valuation_risk_reward: 20%
- business_peer_position: 15%
- sentiment_catalysts: 15%

Valuation Bridge Guidance ({eff_mode}):
{val_guidance}
Keep 3-year growth assumptions realistic relative to the verified 3Y/5Y historical EPS/Revenue/BVPS CAGRs below. Python will deterministically compute exact Year-3 metrics, target prices, CAGRs, and grade-consistency guardrails from your inputs.

Inputs summary:
WF1 Valuation & Profile: {json.dumps({'price': wf1.get('price_at_research'), 'mcap': wf1.get('market_cap'), 'val': wf1.get('valuation_snapshot'), 'conf': wf1.get('data_confidence')}, ensure_ascii=False)}
Verified 5-Year Historical Valuation & Risk Anchor: {json.dumps(hist_summary_for_prompt, ensure_ascii=False)}
WF2 Positioning: {wf2.get('positioning_summary')}
WF3 3M Sentiment: {wf3.get('overall_sentiment')} — {wf3.get('sentiment_summary')}
WF4 Summary: {json.dumps({'pos': wf4.get('positive_points'), 'neg': wf4.get('negative_points'), 'conf': wf4.get('data_confidence')}, ensure_ascii=False)}
WF5 Forensics: {json.dumps({'hard_veto': wf5.get('hard_veto_triggered'), 'summary': wf5.get('forensic_summary'), 'findings': [{'id': f.get('id'), 'title': f.get('title'), 'polarity': f.get('polarity'), 'severity': f.get('severity')} for f in wf5.get('findings', [])]}, ensure_ascii=False)}

Return ONLY valid JSON:
{{
  "schema_version": "1.0",
  "as_of_date": "{today}",
  "company_name": "{wf1.get('company_name')}",
  "ticker": "{wf1.get('ticker')}",
  "horizon": "0-3 years",
  "price_at_research": {json.dumps(wf1.get('price_at_research') or {'value': None, 'currency': wf1.get('reporting_currency'), 'date': today})},
  "scorecard": {{
    "financial_health": {{"score": 7.0, "weight": 0.25, "rationale": "..."}},
    "forensic_quality": {{"score": 7.0, "weight": 0.25, "rationale": "..."}},
    "valuation_risk_reward": {{"score": 6.0, "weight": 0.20, "rationale": "..."}},
    "business_peer_position": {{"score": 7.0, "weight": 0.15, "rationale": "..."}},
    "sentiment_catalysts": {{"score": 6.5, "weight": 0.15, "rationale": "..."}}
  }},
  "target_price_0_3y": {{
    "method": "Forward Normalized EPS × Exit P/E (Corporate) OR Forward BVPS × Exit P/B",
    "metric_name": "Normalized EPS or BVPS or NDCF/Unit",
    "multiple_name": "P/E or P/B or Exit Yield %",
    "starting_metric_normalized": 50.0,
    "normalization_note": "1 sentence noting any one-offs excluded (or 'Based on reported TTM metric').",
    "scenarios": {{
      "bear": {{"growth_cagr_3y_pct": 8.0, "exit_multiple": 18.0, "assumption": "1 concise sentence"}},
      "base": {{"growth_cagr_3y_pct": 14.0, "exit_multiple": 22.0, "assumption": "1 concise sentence"}},
      "bull": {{"growth_cagr_3y_pct": 19.0, "exit_multiple": 26.0, "assumption": "1 concise sentence"}}
    }}
  }},
  "executive_verdict": "2-4 sentence verdict framed strictly for a 0-3 year horizon.",
  "bull_case": ["3-4 concrete points"],
  "bear_case": ["3-4 concrete points"],
  "catalysts_0_3y": [{{"timeframe": "...", "catalyst": "...", "impact": "..."}}],
  "thesis_breakers": [{{"signal": "...", "threshold": "...", "why_it_breaks": "..."}}],
  "disclaimer": "For informational and educational research purposes only. Not personalized investment advice."
}}"""
            wf6, _ = gemini.generate_json(SYSTEM_ANALYST, wf6_prompt, use_google_search=False)
            wf6["as_of_date"] = today
            (tdir / "06-investment-grade.json").write_text(json.dumps(wf6, indent=2), encoding="utf-8")
            compute_ratios.compute_wf6_score(tdir)
            wf6 = json.loads((tdir / "06-investment-grade.json").read_text(encoding="utf-8"))
            tp_log = wf6.get("target_price_0_3y") or {}
            tracker.update(
                "06",
                "done",
                f"WF6 complete: {wf6.get('final_score')}/10 ({wf6.get('action_band')}) · Base Target {tp_log.get('currency', '')} {tp_log.get('base_target', '—')}.",
            )

        # ---------- WF7: Publish Bundle & Update Index in R2 ----------
        tracker.update("07", "running", "WF7: Publishing consolidated dossier & updating library index...")
        bundle = {
            "schema_version": "1.0",
            "slug": slug,
            "generated_at": utc_now(),
            "valuation_history": valuation_history,
            "wf1": wf1,
            "wf2": wf2,
            "wf3": wf3,
            "wf4": wf4,
            "wf4b": wf4b,
            "wf5": wf5,
            "wf6": wf6,
        }
        if r2:
            r2.put_json(f"stocks/{slug}/bundle.json", bundle)
            upsert_r2_index(r2, bundle)
        tracker.update("07", "done", f"Completed! Grade: {wf6.get('final_score')}/10 ({wf6.get('action_band')}).", status="completed")
        return bundle

    except Exception as exc:
        tracker.update(message="Pipeline failed.", status="failed", error=str(exc)[:400])
        raise


def main() -> int:
    parser = argparse.ArgumentParser(description="FundScope Stocks 7-Workflow GitHub Actions Runner")
    parser.add_argument("--seed-bundle", default="", help="Upload a prebuilt bundle.json straight to R2 and update stocks/index.json")
    parser.add_argument("--job-id", default="", help="Job ID created by /api/stocks-run")
    parser.add_argument("--slug", default="", help="Normalized company slug (e.g. titan-nse)")
    parser.add_argument("--company-name", default="", help="Company display name")
    parser.add_argument("--ticker", default="", help="Ticker symbol")
    parser.add_argument("--exchange", default="NSE", help="Primary exchange")
    parser.add_argument("--accounting-mode", default="corporate", choices=["corporate", "bank_nbfc", "insurance", "reit"])
    parser.add_argument("--dry-run", action="store_true", help="Skip R2 uploads and print bundle summary")
    args = parser.parse_args()

    if args.seed_bundle:
        bundle = json.loads(Path(args.seed_bundle).read_text(encoding="utf-8"))
        r2 = build_r2_client()
        if not r2:
            print("ERROR: R2 credentials missing in env.", file=sys.stderr)
            return 1
        r2.put_json(f"stocks/{bundle['slug']}/bundle.json", bundle)
        upsert_r2_index(r2, bundle)
        print(f"OK: Seeded stocks/{bundle['slug']}/bundle.json and updated stocks/index.json in R2.")
        return 0

    if not args.company_name or not args.slug:
        print("ERROR: --company-name and --slug are required.", file=sys.stderr)
        return 1

    bundle = run_7_workflows(
        company_name=args.company_name,
        ticker=args.ticker or args.slug.upper(),
        exchange=args.exchange,
        slug=args.slug,
        accounting_mode=args.accounting_mode,
        job_id=args.job_id,
        dry_run=args.dry_run,
    )
    print(json.dumps({"slug": bundle["slug"], "final_score": bundle["wf6"]["final_score"], "action_band": bundle["wf6"]["action_band"]}, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
