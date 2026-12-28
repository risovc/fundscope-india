#!/usr/bin/env python3
"""Zero-auth public financial data fetcher (multi-market: India, US, Global).

Uses Python 3 standard library only so it works everywhere without pip installs.
Data source hierarchy:
  - Tier 1: SEC EDGAR XBRL Company Facts (US public companies)
  - Tier 2: Screener.in public consolidated/standalone tables (Indian NSE/BSE)
  - Tier 3: Yahoo Finance public quote/chart/search + Google News RSS (global)

If any remote host blocks or rate-limits automated requests, this script exits
cleanly with structured error details so the agent can seamlessly fall back to
web search/browse or a local official Annual Report PDF.
"""

from __future__ import annotations

import argparse
import datetime as dt
import email.utils
import html
import json
import math
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from html.parser import HTMLParser
from typing import Any

USER_AGENT = "EquityResearchSkill/1.0 (open-source-agent-skill; contact: research@example.com)"
BROWSER_UA = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)


def http_get(url: str, headers: dict[str, str] | None = None, timeout: int = 18) -> tuple[str | None, str | None]:
    req_headers = {"User-Agent": BROWSER_UA, "Accept": "*/*"}
    if headers:
        req_headers.update(headers)
    req = urllib.request.Request(url, headers=req_headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read()
            charset = resp.headers.get_content_charset() or "utf-8"
            return raw.decode(charset, errors="replace"), None
    except urllib.error.HTTPError as exc:
        return None, f"HTTP {exc.code}: {exc.reason} ({url})"
    except Exception as exc:
        return None, f"{type(exc).__name__}: {exc} ({url})"


def http_get_json(url: str, headers: dict[str, str] | None = None, timeout: int = 18) -> tuple[Any, str | None]:
    text, err = http_get(url, headers=headers, timeout=timeout)
    if err or text is None:
        return None, err
    try:
        return json.loads(text), None
    except json.JSONDecodeError as exc:
        return None, f"JSON decode error: {exc} ({url})"


def yahoo_search(query: str) -> dict[str, Any]:
    encoded = urllib.parse.quote(query)
    url = f"https://query2.finance.yahoo.com/v1/finance/search?q={encoded}&quotesCount=10&newsCount=5"
    data, err = http_get_json(url)
    if err or not isinstance(data, dict):
        return {"source": "yahoo_search", "tier": 3, "error": err, "quotes": []}
    quotes = []
    for q in data.get("quotes", []):
        if q.get("quoteType") in {"EQUITY", "ETF", "MUTUALFUND", None}:
            quotes.append(
                {
                    "symbol": q.get("symbol"),
                    "shortname": q.get("shortname"),
                    "longname": q.get("longname"),
                    "exchange": q.get("exchDisp") or q.get("exchange"),
                    "sector": q.get("sectorDisp") or q.get("sector"),
                    "industry": q.get("industryDisp") or q.get("industry"),
                    "quoteType": q.get("quoteType"),
                }
            )
    return {"source": "yahoo_search", "tier": 3, "url": url, "quotes": quotes}


def screener_search(query: str) -> dict[str, Any]:
    encoded = urllib.parse.quote(query)
    url = f"https://www.screener.in/api/company/search/?q={encoded}"
    data, err = http_get_json(url)
    if err or not isinstance(data, list):
        return {"source": "screener_in", "tier": 2, "error": err, "matches": []}
    matches = []
    for row in data[:8]:
        path = str(row.get("url", ""))
        m = re.match(r"^/company/([^/]+)/", path)
        symbol = m.group(1) if m else None
        matches.append(
            {
                "name": row.get("name"),
                "symbol": symbol,
                "exchange": "NSE/BSE",
                "url": f"https://www.screener.in{path}" if path else None,
            }
        )
    return {"source": "screener_in", "tier": 2, "url": url, "matches": matches}


def sec_search(query: str) -> dict[str, Any]:
    url = "https://www.sec.gov/files/company_tickers.json"
    data, err = http_get_json(url, headers={"User-Agent": USER_AGENT})
    if err or not isinstance(data, dict):
        return {"source": "sec_edgar", "tier": 1, "error": err, "matches": []}
    q_low = query.strip().lower()
    exact, partial = [], []
    for entry in data.values():
        ticker = str(entry.get("ticker", ""))
        title = str(entry.get("title", ""))
        if ticker.lower() == q_low or title.lower() == q_low:
            exact.append({"ticker": ticker, "name": title, "cik": str(entry["cik_str"]).zfill(10), "exchange": "US (SEC)"})
        elif q_low in title.lower() or q_low in ticker.lower():
            partial.append({"ticker": ticker, "name": title, "cik": str(entry["cik_str"]).zfill(10), "exchange": "US (SEC)"})
    return {"source": "sec_edgar", "tier": 1, "url": url, "matches": (exact + partial)[:8]}


def multi_market_search(query: str) -> dict[str, Any]:
    return {
        "query": query,
        "sec_edgar": sec_search(query),
        "screener_india": screener_search(query),
        "yahoo_global": yahoo_search(query),
    }


def yahoo_chart_quote(symbol: str) -> dict[str, Any]:
    encoded = urllib.parse.quote(symbol)
    url = f"https://query1.finance.yahoo.com/v8/finance/chart/{encoded}?range=5d&interval=1d"
    data, err = http_get_json(url)
    if err or not isinstance(data, dict):
        return {"source": "yahoo_chart", "tier": 3, "url": url, "error": err}
    results = (data.get("chart") or {}).get("result") or []
    if not results:
        return {"source": "yahoo_chart", "tier": 3, "url": url, "error": "No chart result"}
    meta = results[0].get("meta") or {}
    return {
        "source": "yahoo_chart",
        "tier": 3,
        "url": f"https://finance.yahoo.com/quote/{encoded}",
        "symbol": meta.get("symbol"),
        "longName": meta.get("longName"),
        "shortName": meta.get("shortName"),
        "exchangeName": meta.get("fullExchangeName") or meta.get("exchangeName"),
        "currency": meta.get("currency"),
        "regularMarketPrice": meta.get("regularMarketPrice"),
        "fiftyTwoWeekHigh": meta.get("fiftyTwoWeekHigh"),
        "fiftyTwoWeekLow": meta.get("fiftyTwoWeekLow"),
        "regularMarketTime": (
            dt.datetime.fromtimestamp(meta["regularMarketTime"], dt.timezone.utc).strftime("%Y-%m-%d")
            if meta.get("regularMarketTime")
            else None
        ),
    }


def sec_lookup_cik(ticker: str) -> dict[str, Any]:
    """Lookup SEC CIK for a US ticker using official SEC company_tickers.json."""
    clean = ticker.split(".")[0].upper()
    url = "https://www.sec.gov/files/company_tickers.json"
    data, err = http_get_json(url, headers={"User-Agent": USER_AGENT})
    if err or not isinstance(data, dict):
        return {"found": False, "error": err}
    for entry in data.values():
        if str(entry.get("ticker", "")).upper() == clean:
            cik = str(entry["cik_str"]).zfill(10)
            return {
                "found": True,
                "cik": cik,
                "ticker": entry.get("ticker"),
                "title": entry.get("title"),
                "submissions_url": f"https://data.sec.gov/submissions/CIK{cik}.json",
                "facts_url": f"https://data.sec.gov/api/xbrl/companyfacts/CIK{cik}.json",
            }
    return {"found": False, "error": f"Ticker '{clean}' not found in SEC EDGAR."}


SEC_TAGS: dict[str, dict[str, list[str]]] = {
    "balance_sheet": {
        "total_assets": ["Assets"],
        "total_liabilities": ["Liabilities"],
        "total_equity": ["StockholdersEquity", "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest"],
        "cash_and_equivalents": [
            "CashAndCashEquivalentsAtCarryingValue",
            "CashCashEquivalentsAndShortTermInvestments",
        ],
        "accounts_receivable": ["AccountsReceivableNetCurrent", "ReceivablesNetCurrent"],
        "inventory": ["InventoryNet"],
        "current_assets": ["AssetsCurrent"],
        "current_liabilities": ["LiabilitiesCurrent"],
        "ppe_net": ["PropertyPlantAndEquipmentNet"],
        "goodwill_and_intangibles": ["Goodwill", "IntangibleAssetsNetExcludingGoodwill"],
        "short_term_debt": ["ShortTermBorrowings", "LongTermDebtCurrent", "DebtCurrent"],
        "long_term_debt": ["LongTermDebtNoncurrent", "LongTermDebt"],
        "accounts_payable": ["AccountsPayableCurrent"],
        "retained_earnings": ["RetainedEarningsAccumulatedDeficit"],
    },
    "income_statement": {
        "revenue": [
            "RevenueFromContractWithCustomerExcludingAssessedTax",
            "Revenues",
            "SalesRevenueNet",
        ],
        "cost_of_revenue": ["CostOfGoodsAndServicesSold", "CostOfRevenue"],
        "gross_profit": ["GrossProfit"],
        "operating_income": ["OperatingIncomeLoss"],
        "interest_expense": ["InterestExpense", "InterestExpenseDebt"],
        "pretax_income": [
            "IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest",
            "IncomeLossFromContinuingOperationsBeforeIncomeTaxesMinorityInterestAndIncomeLossFromEquityMethodInvestments",
        ],
        "tax_expense": ["IncomeTaxExpenseBenefit"],
        "net_income": ["NetIncomeLoss"],
        "diluted_eps": ["EarningsPerShareDiluted"],
        "diluted_shares": ["WeightedAverageNumberOfDilutedSharesOutstanding"],
    },
    "cash_flow": {
        "operating_cash_flow": ["NetCashProvidedByUsedInOperatingActivities"],
        "capex": ["PaymentsToAcquirePropertyPlantAndEquipment"],
        "investing_cash_flow": ["NetCashProvidedByUsedInInvestingActivities"],
        "financing_cash_flow": ["NetCashProvidedByUsedInFinancingActivities"],
        "dividends_paid": ["PaymentsOfDividends", "PaymentsOfDividendsCommonStock"],
        "share_buybacks": ["PaymentsForRepurchaseOfCommonStock"],
        "depreciation_amortization": [
            "DepreciationDepletionAndAmortization",
            "DepreciationAndAmortization",
        ],
        "cash_taxes_paid": ["IncomeTaxesPaidNet", "IncomeTaxesPaid"],
    },
}


def _extract_sec_series(us_gaap: dict[str, Any], tag_candidates: list[str], statement_kind: str) -> dict[str, Any]:
    for tag in tag_candidates:
        node = us_gaap.get(tag)
        if not node:
            continue
        units = node.get("units") or {}
        unit_key = "USD" if "USD" in units else ("USD/shares" if "USD/shares" in units else ("shares" if "shares" in units else next(iter(units), None)))
        if not unit_key:
            continue
        entries = units[unit_key]
        annual: dict[str, tuple[str, str, float]] = {}
        latest_q: tuple[str, str, float] | None = None
        for row in entries:
            form = str(row.get("form", ""))
            fp = str(row.get("fp", ""))
            val = row.get("val")
            end = str(row.get("end", ""))
            if val is None or len(end) < 10:
                continue
            # Filter full-year vs instant for 10-K / 20-F / 40-F
            if form in {"10-K", "20-F", "40-F"} and fp == "FY":
                if statement_kind != "balance_sheet":
                    start = str(row.get("start", ""))
                    if start:
                        try:
                            days = (dt.date.fromisoformat(end) - dt.date.fromisoformat(start)).days
                            if days < 300:
                                continue
                        except ValueError:
                            pass
                # Derive actual fiscal year from period end date (Jan-Feb fiscal year-ends belong to prior calendar year label if needed; standard uses end year)
                fy_year = end[:4]
                fy_label = f"FY{fy_year}"
                prev = annual.get(fy_label)
                filed = str(row.get("filed", ""))
                if prev is None or (end, filed) >= (prev[0], prev[1]):
                    annual[fy_label] = (end, filed, float(val))
            elif statement_kind == "balance_sheet" and form in {"10-Q", "6-K"}:
                filed = str(row.get("filed", ""))
                if latest_q is None or end > latest_q[0] or (end == latest_q[0] and filed > latest_q[1]):
                    latest_q = (end, filed, float(val))
        if annual:
            all_fys = sorted(annual.keys())
            sorted_fys = all_fys[-3:]
            hist_fys = all_fys[-6:]
            values = {k: annual[k][2] for k in sorted_fys}
            history_6y = {k: {"end": annual[k][0], "value": annual[k][2]} for k in hist_fys}
            interim = {"end_date": latest_q[0], "value": latest_q[2]} if latest_q else None
            return {
                "tag": tag,
                "unit": unit_key,
                "values": values,
                "history_6y": history_6y,
                "latest_interim": interim,
            }
    return {"tag": None, "unit": None, "values": {}, "history_6y": {}, "latest_interim": None}


def sec_edgar_financials(ticker: str) -> dict[str, Any]:
    lookup = sec_lookup_cik(ticker)
    if not lookup.get("found"):
        return {"source": "sec_edgar", "tier": 1, "error": lookup.get("error")}
    facts, err = http_get_json(lookup["facts_url"], headers={"User-Agent": USER_AGENT}, timeout=25)
    if err or not isinstance(facts, dict):
        return {"source": "sec_edgar", "tier": 1, "url": lookup["facts_url"], "error": err}
    taxonomies = facts.get("facts") or {}
    gaap = taxonomies.get("us-gaap") or taxonomies.get("ifrs-full") or {}
    out: dict[str, Any] = {
        "source": "sec_edgar",
        "tier": 1,
        "entity_name": facts.get("entityName"),
        "cik": lookup["cik"],
        "url": f"https://www.sec.gov/edgar/browse/?CIK={lookup['cik']}",
        "facts_api_url": lookup["facts_url"],
        "statements": {},
    }
    for stmt_name, mapping in SEC_TAGS.items():
        stmt_out = {}
        for field, tags in mapping.items():
            stmt_out[field] = _extract_sec_series(gaap, tags, stmt_name)
        out["statements"][stmt_name] = stmt_out
    return out


class ScreenerParser(HTMLParser):
    """Lightweight stdlib HTML parser for Screener.in public company pages."""

    def __init__(self) -> None:
        super().__init__()
        self.section_id: str | None = None
        self.in_table = False
        self.in_row = False
        self.in_cell = False
        self.current_cell: list[str] = []
        self.current_row: list[str] = []
        self.tables: dict[str, list[list[str]]] = {}
        self.in_top_ratio_li = False
        self.top_ratio_text: list[str] = []
        self.top_ratios: list[str] = []
        self.in_title = False
        self.title = ""

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        attr_map = dict(attrs)
        if tag == "title":
            self.in_title = True
        elif tag == "section" and attr_map.get("id"):
            self.section_id = attr_map["id"]
        elif tag == "table" and self.section_id:
            self.in_table = True
            self.tables.setdefault(self.section_id, [])
        elif tag == "tr" and self.in_table:
            self.in_row = True
            self.current_row = []
        elif tag in {"td", "th"} and self.in_row:
            self.in_cell = True
            self.current_cell = []
        elif tag == "li" and "flex" in (attr_map.get("class") or ""):
            self.in_top_ratio_li = True
            self.top_ratio_text = []

    def handle_endtag(self, tag: str) -> None:
        if tag == "title":
            self.in_title = False
        elif tag == "section":
            self.section_id = None
            self.in_table = False
        elif tag == "table":
            self.in_table = False
        elif tag == "tr" and self.in_row:
            self.in_row = False
            if self.section_id and any(c.strip() for c in self.current_row):
                self.tables[self.section_id].append(self.current_row)
        elif tag in {"td", "th"} and self.in_cell:
            self.in_cell = False
            text = re.sub(r"\s+", " ", "".join(self.current_cell)).strip()
            self.current_row.append(text)
        elif tag == "li" and self.in_top_ratio_li:
            self.in_top_ratio_li = False
            text = re.sub(r"\s+", " ", "".join(self.top_ratio_text)).strip()
            if text:
                self.top_ratios.append(text)

    def handle_data(self, data: str) -> None:
        if self.in_title:
            self.title += data
        if self.in_cell:
            self.current_cell.append(data)
        if self.in_top_ratio_li:
            self.top_ratio_text.append(data)


def screener_india_fetch(symbol: str, basis: str = "consolidated") -> dict[str, Any]:
    clean = re.sub(r"\.(NS|BO)$", "", symbol.upper())
    suffix = "consolidated/" if basis == "consolidated" else ""
    url = f"https://www.screener.in/company/{urllib.parse.quote(clean)}/{suffix}"
    page, err = http_get(url)
    if err or not page:
        if basis == "consolidated":
            return screener_india_fetch(symbol, basis="standalone")
        return {"source": "screener_in", "tier": 2, "url": url, "error": err}
    parser = ScreenerParser()
    parser.feed(page)
    relevant_sections = {
        k: v
        for k, v in parser.tables.items()
        if k in {"profit-loss", "balance-sheet", "cash-flow", "quarters", "ratios", "shareholding"}
    }
    return {
        "source": "screener_in",
        "tier": 2,
        "basis": basis.capitalize(),
        "url": url,
        "title": parser.title.strip(),
        "top_ratios": parser.top_ratios[:15],
        "tables": relevant_sections,
    }


def google_news_rss(company_name: str, days: int = 90) -> dict[str, Any]:
    """Fetch company news strictly within the last `days` days from Google News RSS."""
    today = dt.date.today()
    cutoff = today - dt.timedelta(days=days)
    q = urllib.parse.quote(f'"{company_name}" stock OR earnings OR quarterly OR regulatory when:{days}d')
    url = f"https://news.google.com/rss/search?q={q}&hl=en-US&gl=US&ceid=US:en"
    xml_text, err = http_get(url)
    if err or not xml_text:
        return {
            "source": "google_news_rss",
            "tier": 3,
            "url": url,
            "window_start_date": cutoff.isoformat(),
            "window_end_date": today.isoformat(),
            "error": err,
            "items": [],
        }
    items = []
    try:
        root = ET.fromstring(xml_text)
        for node in root.findall("./channel/item"):
            title = html.unescape(node.findtext("title") or "").strip()
            link = (node.findtext("link") or "").strip()
            pub_raw = (node.findtext("pubDate") or "").strip()
            source_el = node.find("source")
            source_name = (source_el.text or "").strip() if source_el is not None else ""
            pub_date = None
            if pub_raw:
                try:
                    parsed = email.utils.parsedate_to_datetime(pub_raw)
                    pub_date = parsed.date()
                except Exception:
                    pub_date = None
            if pub_date and pub_date < cutoff:
                continue
            items.append(
                {
                    "date": pub_date.isoformat() if pub_date else None,
                    "headline": title,
                    "source_name": source_name,
                    "url": link,
                }
            )
    except ET.ParseError as exc:
        return {"source": "google_news_rss", "tier": 3, "url": url, "error": f"XML parse error: {exc}", "items": []}

    items.sort(key=lambda x: x.get("date") or "", reverse=True)
    return {
        "source": "google_news_rss",
        "tier": 3,
        "url": url,
        "window_start_date": cutoff.isoformat(),
        "window_end_date": today.isoformat(),
        "count": len(items[:25]),
        "items": items[:25],
    }


# ---------- 5-Year Historical Valuation, Multiples & Risk Metrics ----------

def _to_float(val: Any) -> float | None:
    if val is None or isinstance(val, bool):
        return None
    if isinstance(val, (int, float)):
        return float(val) if math.isfinite(float(val)) else None
    s = str(val).strip().replace(",", "").replace("%", "")
    if not s:
        return None
    try:
        v = float(s)
        return v if math.isfinite(v) else None
    except ValueError:
        return None


def _percentile(sorted_vals: list[float], pct: float) -> float | None:
    if not sorted_vals:
        return None
    if len(sorted_vals) == 1:
        return round(sorted_vals[0], 2)
    idx = (pct / 100.0) * (len(sorted_vals) - 1)
    lo = int(math.floor(idx))
    hi = int(math.ceil(idx))
    if lo == hi:
        return round(sorted_vals[lo], 2)
    frac = idx - lo
    return round(sorted_vals[lo] * (1.0 - frac) + sorted_vals[hi] * frac, 2)


def _summarize_multiple_band(
    values: list[float],
    current: float | None = None,
    official_median: float | None = None,
    max_sane: float = 350.0,
) -> dict[str, Any] | None:
    clean = sorted(v for v in values if v is not None and 0.1 < v <= max_sane)
    if len(clean) < 8:
        return None
    cur = current if (current is not None and 0.1 < current <= max_sane) else clean[-1]
    below = sum(1 for v in clean if v <= cur)
    pct_rank = round((below / len(clean)) * 100.0, 1)
    med = round(official_median, 2) if (official_median is not None and 0.1 < official_median <= max_sane) else _percentile(clean, 50.0)
    return {
        "current": round(cur, 2),
        "p10": _percentile(clean, 10.0),
        "p25": _percentile(clean, 25.0),
        "median_5y": med,
        "p75": _percentile(clean, 75.0),
        "p90": _percentile(clean, 90.0),
        "min_5y": round(clean[0], 2),
        "max_5y": round(clean[-1], 2),
        "current_percentile": pct_rank,
        "samples": len(clean),
    }


def _calc_cagr(start_val: float | None, end_val: float | None, years: float) -> float | None:
    if start_val is None or end_val is None or start_val <= 0 or end_val <= 0 or years <= 0.4:
        return None
    return round((((end_val / start_val) ** (1.0 / years)) - 1.0) * 100.0, 2)


def _dated_series_cagr(series: list[tuple[str, float]], target_years: float) -> float | None:
    """Compute CAGR from a sorted `[(YYYY-MM-DD, val)]` series over ~target_years."""
    if len(series) < 2:
        return None
    try:
        end_date = dt.date.fromisoformat(series[-1][0])
        end_val = series[-1][1]
        if end_val <= 0:
            return None
        target_start = end_date - dt.timedelta(days=int(round(target_years * 365.25)))
        best = min(series[:-1], key=lambda item: abs((dt.date.fromisoformat(item[0]) - target_start).days))
        start_date = dt.date.fromisoformat(best[0])
        actual_years = (end_date - start_date).days / 365.25
        if actual_years < max(0.7, target_years * 0.65):
            return None
        return _calc_cagr(best[1], end_val, actual_years)
    except ValueError:
        return None


def _compute_price_risk_metrics(
    price_series: list[tuple[str, float]],
    dma50_val: float | None = None,
    dma200_val: float | None = None,
) -> dict[str, Any]:
    if not price_series:
        return {}
    prices = [p for _, p in price_series if p > 0]
    if not prices:
        return {}
    cur_date, cur_price = price_series[-1]
    try:
        cutoff_52w = (dt.date.fromisoformat(cur_date) - dt.timedelta(days=366)).isoformat()
    except ValueError:
        cutoff_52w = ""
    last_52w = [p for d, p in price_series if d >= cutoff_52w and p > 0] or prices[-52:]
    high_52w = max(last_52w)
    low_52w = min(last_52w)
    pct_from_high = round(((cur_price - high_52w) / high_52w) * 100.0, 2) if high_52w > 0 else None

    # 5-Year Max Drawdown
    peak = prices[0]
    max_dd = 0.0
    for p in prices:
        if p > peak:
            peak = p
        if peak > 0:
            dd = ((p - peak) / peak) * 100.0
            if dd < max_dd:
                max_dd = dd

    # Annualized volatility from weekly log returns
    rets = []
    for i in range(1, len(prices)):
        if prices[i - 1] > 0 and prices[i] > 0:
            rets.append(math.log(prices[i] / prices[i - 1]))
    ann_vol = None
    if len(rets) >= 12:
        mean_r = sum(rets) / len(rets)
        var_r = sum((r - mean_r) ** 2 for r in rets) / (len(rets) - 1)
        ann_vol = round(math.sqrt(var_r) * math.sqrt(52.0) * 100.0, 1)

    if dma50_val is None and len(prices) >= 10:
        dma50_val = sum(prices[-10:]) / 10.0
    if dma200_val is None and len(prices) >= 40:
        dma200_val = sum(prices[-40:]) / 40.0

    pct_vs_dma200 = round(((cur_price - dma200_val) / dma200_val) * 100.0, 2) if (dma200_val and dma200_val > 0) else None
    return {
        "current_price": round(cur_price, 2),
        "price_date": cur_date,
        "high_52w": round(high_52w, 2),
        "low_52w": round(low_52w, 2),
        "pct_from_52w_high": pct_from_high,
        "dma_50": round(dma50_val, 2) if dma50_val is not None else None,
        "dma_200": round(dma200_val, 2) if dma200_val is not None else None,
        "pct_vs_dma_200": pct_vs_dma200,
        "price_cagr_1y_pct": _dated_series_cagr(price_series, 1.0),
        "price_cagr_3y_pct": _dated_series_cagr(price_series, 3.0),
        "price_cagr_5y_pct": _dated_series_cagr(price_series, 5.0),
        "max_drawdown_5y_pct": round(max_dd, 1),
        "annualized_volatility_pct": ann_vol,
    }


def _downsample_chart(
    price_series: list[tuple[str, float]],
    dma200_map: dict[str, float],
    max_points: int = 64,
) -> list[dict[str, Any]]:
    if not price_series:
        return []
    n = len(price_series)
    if n <= max_points:
        picked = price_series
    else:
        step = (n - 1) / (max_points - 1)
        idxs = sorted({int(round(i * step)) for i in range(max_points - 1)} | {n - 1})
        picked = [price_series[i] for i in idxs]
    out = []
    for d, p in picked:
        row: dict[str, Any] = {"d": d, "p": round(p, 2)}
        if d in dma200_map and dma200_map[d] is not None:
            row["dma200"] = round(dma200_map[d], 2)
        out.append(row)
    return out


def _screener_resolve_id(symbol: str) -> tuple[int | None, bool]:
    clean = re.sub(r"\.(NS|BO)$", "", symbol.upper())
    url = f"https://www.screener.in/api/company/search/?q={urllib.parse.quote(clean)}"
    data, err = http_get_json(url)
    if err or not isinstance(data, list) or not data:
        return None, True
    for row in data:
        path = str(row.get("url", ""))
        m = re.match(r"^/company/([^/]+)/", path)
        if m and m.group(1).upper() == clean:
            return int(row["id"]), ("consolidated" in path)
    first = data[0]
    return int(first["id"]), ("consolidated" in str(first.get("url", "")))


def screener_history_5y(
    symbol: str,
    accounting_mode: str = "corporate",
    basis: str = "consolidated",
) -> dict[str, Any]:
    """Fetch 5-year weekly Price, 200-DMA, P/E, P/B, EV/EBITDA & TTM EPS from Screener.in."""
    cid, has_cons = _screener_resolve_id(symbol)
    if not cid:
        return {"available": False, "source": "screener_5y", "error": f"Could not resolve Screener ID for {symbol}"}
    cons_flag = "true" if (basis == "consolidated" and has_cons) else "false"
    base_url = f"https://www.screener.in/api/company/{cid}/chart/"

    def _get_chart(metric_q: str) -> dict[str, Any]:
        qs = urllib.parse.urlencode({"q": metric_q, "days": "1825", "consolidated": cons_flag})
        d, e = http_get_json(f"{base_url}?{qs}")
        if (e or not isinstance(d, dict)) and cons_flag == "true":
            qs2 = urllib.parse.urlencode({"q": metric_q, "days": "1825", "consolidated": "false"})
            d, e = http_get_json(f"{base_url}?{qs2}")
        return d if isinstance(d, dict) else {}

    def _ds_by_metric(chart: dict[str, Any], name: str) -> list[Any]:
        for ds in chart.get("datasets") or []:
            if str(ds.get("metric", "")).lower() == name.lower():
                return ds.get("values") or []
        return []

    price_chart = _get_chart("Price-DMA50-DMA200-Volume")
    pe_chart = _get_chart("Price to Earning-Median PE-EPS")
    ev_chart = _get_chart("EV Multiple-Median EV Multiple-EBITDA")
    pb_chart = _get_chart("Price to book value-Median PBV-Book value")

    price_series: list[tuple[str, float]] = []
    for row in _ds_by_metric(price_chart, "Price"):
        if len(row) >= 2:
            v = _to_float(row[1])
            if v is not None and v > 0:
                price_series.append((str(row[0]), v))
    price_series.sort(key=lambda x: x[0])

    dma50_vals = [(_to_float(r[1])) for r in _ds_by_metric(price_chart, "DMA50") if len(r) >= 2]
    dma50_latest = next((v for v in reversed(dma50_vals) if v is not None), None)
    dma200_map: dict[str, float] = {}
    dma200_latest = None
    for r in _ds_by_metric(price_chart, "DMA200"):
        if len(r) >= 2:
            v = _to_float(r[1])
            if v is not None:
                dma200_map[str(r[0])] = v
                dma200_latest = v

    # Multiples
    pe_vals = [_to_float(r[1]) for r in _ds_by_metric(pe_chart, "Price to Earning") if len(r) >= 2]
    pe_vals_clean = [v for v in pe_vals if v is not None]
    med_pe_rows = _ds_by_metric(pe_chart, "Median PE")
    med_pe_official = _to_float(med_pe_rows[-1][1]) if (med_pe_rows and len(med_pe_rows[-1]) >= 2) else None
    pe_band = _summarize_multiple_band(
        pe_vals_clean,
        current=pe_vals_clean[-1] if pe_vals_clean else None,
        official_median=med_pe_official,
    )

    ev_vals = [_to_float(r[1]) for r in _ds_by_metric(ev_chart, "EV Multiple") if len(r) >= 2]
    ev_vals_clean = [v for v in ev_vals if v is not None]
    med_ev_rows = _ds_by_metric(ev_chart, "Median EV Multiple")
    med_ev_official = _to_float(med_ev_rows[-1][1]) if (med_ev_rows and len(med_ev_rows[-1]) >= 2) else None
    ev_band = _summarize_multiple_band(
        ev_vals_clean,
        current=ev_vals_clean[-1] if ev_vals_clean else None,
        official_median=med_ev_official,
        max_sane=250.0,
    )

    pb_vals = [_to_float(r[1]) for r in _ds_by_metric(pb_chart, "Price to book value") if len(r) >= 2]
    pb_vals_clean = [v for v in pb_vals if v is not None]
    med_pb_rows = _ds_by_metric(pb_chart, "Median PBV")
    med_pb_official = _to_float(med_pb_rows[-1][1]) if (med_pb_rows and len(med_pb_rows[-1]) >= 2) else None
    pb_band = _summarize_multiple_band(
        pb_vals_clean,
        current=pb_vals_clean[-1] if pb_vals_clean else None,
        official_median=med_pb_official,
        max_sane=120.0,
    )

    # EPS & Book Value historical series
    eps_series = sorted(
        [(str(r[0]), v) for r in _ds_by_metric(pe_chart, "EPS") if len(r) >= 2 and (v := _to_float(r[1])) is not None],
        key=lambda x: x[0],
    )
    bv_series = sorted(
        [(str(r[0]), v) for r in _ds_by_metric(pb_chart, "Book value") if len(r) >= 2 and (v := _to_float(r[1])) is not None],
        key=lambda x: x[0],
    )

    price_metrics = _compute_price_risk_metrics(price_series, dma50_val=dma50_latest, dma200_val=dma200_latest)
    primary_mult = "P/B" if (accounting_mode in {"bank_nbfc", "insurance"} and pb_band) else ("P/E" if pe_band else ("EV/EBITDA" if ev_band else "P/B"))

    return {
        "available": bool(price_series),
        "source": "screener_5y",
        "screener_id": cid,
        "primary_multiple_name": primary_mult,
        "price_metrics": price_metrics,
        "multiple_bands": {
            "pe": pe_band,
            "pb": pb_band,
            "ev_ebitda": ev_band,
        },
        "growth_history": {
            "eps_cagr_3y_pct": _dated_series_cagr(eps_series, 3.0),
            "eps_cagr_5y_pct": _dated_series_cagr(eps_series, 4.5),
            "bvps_cagr_3y_pct": _dated_series_cagr(bv_series, 3.0),
            "bvps_cagr_5y_pct": _dated_series_cagr(bv_series, 4.5),
            "latest_ttm_eps": round(eps_series[-1][1], 2) if eps_series else None,
            "latest_bvps": round(bv_series[-1][1], 2) if bv_series else None,
        },
        "chart_series": _downsample_chart(price_series, dma200_map, max_points=64),
    }


def cnbc_quote(symbol: str) -> dict[str, Any]:
    """Fetch live US stock quote, P/E, EPS, Market Cap & 52W High/Low from CNBC public feed."""
    clean = symbol.split(".")[0].upper()
    url = (
        f"https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol"
        f"?symbols={urllib.parse.quote(clean)}&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json"
    )
    data, err = http_get_json(url)
    if err or not isinstance(data, dict):
        return {"source": "cnbc_quote", "tier": 3, "error": err}
    quotes = (data.get("FormattedQuoteResult") or {}).get("FormattedQuote") or []
    if not quotes or not isinstance(quotes[0], dict):
        return {"source": "cnbc_quote", "tier": 3, "error": "No quote returned"}
    q = quotes[0]
    return {
        "source": "cnbc_quote",
        "tier": 3,
        "symbol": q.get("symbol") or clean,
        "name": q.get("name"),
        "exchange": q.get("exchange"),
        "currency": q.get("currencyCode") or "USD",
        "price": _to_float(q.get("last")),
        "market_cap_display": q.get("mktcapView"),
        "pe_ttm": _to_float(q.get("pe")),
        "eps_ttm": _to_float(q.get("eps")),
        "high_52w": _to_float(q.get("yrhiprice")),
        "low_52w": _to_float(q.get("yrloprice")),
        "dividend_yield_pct": _to_float(q.get("dividendyield")),
        "beta": _to_float(q.get("beta")),
    }


def stockanalysis_history_5y(symbol: str) -> list[tuple[str, float]]:
    clean = symbol.split(".")[0].upper()
    url = f"https://stockanalysis.com/api/symbol/s/{urllib.parse.quote(clean)}/history?range=5Y&period=Weekly"
    data, err = http_get_json(url)
    if err or not isinstance(data, dict):
        return []
    rows = data.get("data") or []
    out: list[tuple[str, float]] = []
    for r in rows:
        t = str(r.get("t", ""))
        c = _to_float(r.get("a") if r.get("a") is not None else r.get("c"))
        if len(t) == 10 and c is not None and c > 0:
            out.append((t, c))
    out.sort(key=lambda x: x[0])
    return out


def us_history_5y(
    symbol: str,
    accounting_mode: str = "corporate",
    sec_data: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Build 5Y historical price, 200-DMA, P/E & P/B bands for US stocks via StockAnalysis + CNBC + SEC EDGAR."""
    price_series = stockanalysis_history_5y(symbol)
    quote = cnbc_quote(symbol)
    sec = sec_data if (sec_data and not sec_data.get("error")) else sec_edgar_financials(symbol)

    # Compute 40-week (~200-day) moving average series
    dma200_map: dict[str, float] = {}
    for idx in range(len(price_series)):
        if idx >= 39:
            window = [p for _, p in price_series[idx - 39 : idx + 1]]
            dma200_map[price_series[idx][0]] = sum(window) / len(window)

    price_metrics = _compute_price_risk_metrics(price_series)
    if quote.get("price"):
        price_metrics["current_price"] = quote["price"]
        if price_metrics.get("dma_200") and price_metrics["dma_200"] > 0:
            price_metrics["pct_vs_dma_200"] = round(
                ((quote["price"] - price_metrics["dma_200"]) / price_metrics["dma_200"]) * 100.0, 2
            )
    if quote.get("high_52w"):
        price_metrics["high_52w"] = quote["high_52w"]
    if quote.get("low_52w"):
        price_metrics["low_52w"] = quote["low_52w"]
    if price_metrics.get("current_price") and price_metrics.get("high_52w"):
        price_metrics["pct_from_52w_high"] = round(
            ((price_metrics["current_price"] - price_metrics["high_52w"]) / price_metrics["high_52w"]) * 100.0, 2
        )

    # Extract 5-6Y EPS, Revenue, Equity & Shares from SEC EDGAR history_6y
    stmts = (sec.get("statements") or {}) if isinstance(sec, dict) else {}
    inc = stmts.get("income_statement") or {}
    bs = stmts.get("balance_sheet") or {}

    eps_hist_map = (inc.get("diluted_eps") or {}).get("history_6y") or {}
    rev_hist_map = (inc.get("revenue") or {}).get("history_6y") or {}
    eq_hist_map = (bs.get("total_equity") or {}).get("history_6y") or {}
    sh_hist_map = (inc.get("diluted_shares") or {}).get("history_6y") or {}

    eps_points = sorted([(v["end"], v["value"]) for v in eps_hist_map.values() if v.get("value") is not None], key=lambda x: x[0])
    rev_points = sorted([(v["end"], v["value"]) for v in rev_hist_map.values() if v.get("value") is not None], key=lambda x: x[0])

    # Reconstruct BVPS per fiscal year when equity & diluted shares exist
    bvps_points: list[tuple[str, float]] = []
    for fy, eq_node in sorted(eq_hist_map.items()):
        sh_node = sh_hist_map.get(fy)
        if eq_node and sh_node and sh_node.get("value") and sh_node["value"] > 0:
            bvps_points.append((eq_node["end"], eq_node["value"] / sh_node["value"]))
    bvps_points.sort(key=lambda x: x[0])

    # Pair each weekly price with latest prior fiscal year EPS / BVPS (and current TTM EPS if available)
    def _build_band_from_annual(annual_pts: list[tuple[str, float]], cur_mult: float | None, max_sane: float) -> dict[str, Any] | None:
        if not price_series or not annual_pts:
            return None
        mults: list[float] = []
        for d, p in price_series:
            # Find latest annual observation on or before date d (or earliest if d precedes first FY)
            applicable = None
            for ad, av in annual_pts:
                if ad <= d:
                    applicable = av
            if applicable is None:
                applicable = annual_pts[0][1]
            if applicable and applicable > 0:
                mults.append(p / applicable)
        return _summarize_multiple_band(mults, current=cur_mult, max_sane=max_sane)

    pe_band = _build_band_from_annual(eps_points, quote.get("pe_ttm"), max_sane=350.0)
    cur_pb = (
        round(price_metrics["current_price"] / bvps_points[-1][1], 2)
        if (price_metrics.get("current_price") and bvps_points and bvps_points[-1][1] > 0)
        else None
    )
    pb_band = _build_band_from_annual(bvps_points, cur_pb, max_sane=120.0)

    primary_mult = "P/B" if (accounting_mode in {"bank_nbfc", "insurance"} and pb_band) else ("P/E" if pe_band else "P/B")
    return {
        "available": bool(price_series),
        "source": "stockanalysis_sec_5y",
        "primary_multiple_name": primary_mult,
        "live_quote": quote if not quote.get("error") else None,
        "price_metrics": price_metrics,
        "multiple_bands": {
            "pe": pe_band,
            "pb": pb_band,
            "ev_ebitda": None,
        },
        "growth_history": {
            "eps_cagr_3y_pct": _dated_series_cagr(eps_points, 3.0),
            "eps_cagr_5y_pct": _dated_series_cagr(eps_points, 4.5),
            "revenue_cagr_3y_pct": _dated_series_cagr(rev_points, 3.0),
            "revenue_cagr_5y_pct": _dated_series_cagr(rev_points, 4.5),
            "bvps_cagr_3y_pct": _dated_series_cagr(bvps_points, 3.0),
            "bvps_cagr_5y_pct": _dated_series_cagr(bvps_points, 4.5),
            "latest_ttm_eps": quote.get("eps_ttm") or (round(eps_points[-1][1], 2) if eps_points else None),
            "latest_bvps": round(bvps_points[-1][1], 2) if bvps_points else None,
        },
        "chart_series": _downsample_chart(price_series, dma200_map, max_points=64),
    }


def fetch_historical_valuation(
    symbol: str,
    exchange: str = "NSE",
    accounting_mode: str = "corporate",
    sec_data: dict[str, Any] | None = None,
) -> dict[str, Any]:
    ex = (exchange or "").upper()
    sym = (symbol or "").upper()
    if ex in {"NSE", "BSE"} or sym.endswith((".NS", ".BO")):
        return screener_history_5y(sym, accounting_mode=accounting_mode)
    if ex in {"US", "NYSE", "NASDAQ"} or "." not in sym:
        return us_history_5y(sym, accounting_mode=accounting_mode, sec_data=sec_data)
    return {"available": False, "source": "unavailable", "price_metrics": {}, "multiple_bands": {}, "growth_history": {}, "chart_series": []}


def main() -> int:
    parser = argparse.ArgumentParser(description="Zero-auth public financial data fetcher")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_search = sub.add_parser("search", help="Search company tickers across exchanges")
    p_search.add_argument("query")

    p_quote = sub.add_parser("quote", help="Fetch latest market price & quote metadata")
    p_quote.add_argument("symbol", help="Symbol e.g. INFY.NS, GOOGL, AAPL")

    p_sec = sub.add_parser("sec-financials", help="Fetch Tier-1 XBRL financials from SEC EDGAR (US)")
    p_sec.add_argument("ticker", help="US ticker e.g. AAPL, MSFT, GOOGL")

    p_ind = sub.add_parser("india-financials", help="Fetch Tier-2 consolidated/standalone tables from Screener.in (India)")
    p_ind.add_argument("symbol", help="NSE/BSE symbol e.g. INFY, HDFCBANK, TITAN")
    p_ind.add_argument("--basis", default="consolidated", choices=["consolidated", "standalone"])

    p_hist = sub.add_parser("history", help="Fetch 5-year historical price, valuation percentiles & risk metrics")
    p_hist.add_argument("symbol", help="Symbol e.g. TITAN, HDFCBANK, GOOGL")
    p_hist.add_argument("--exchange", default="NSE")
    p_hist.add_argument("--mode", default="corporate", choices=["corporate", "bank_nbfc", "insurance", "reit"])

    p_news = sub.add_parser("news", help="Fetch recent news within lookback window (default 90 days)")
    p_news.add_argument("company_name")
    p_news.add_argument("--days", type=int, default=90)

    args = parser.parse_args()
    if args.cmd == "search":
        result = multi_market_search(args.query)
    elif args.cmd == "quote":
        result = cnbc_quote(args.symbol) if "." not in args.symbol else yahoo_chart_quote(args.symbol)
    elif args.cmd == "sec-financials":
        result = sec_edgar_financials(args.ticker)
    elif args.cmd == "india-financials":
        result = screener_india_fetch(args.symbol, basis=args.basis)
    elif args.cmd == "history":
        result = fetch_historical_valuation(args.symbol, exchange=args.exchange, accounting_mode=args.mode)
    elif args.cmd == "news":
        result = google_news_rss(args.company_name, days=args.days)
    else:
        return 1

    print(json.dumps(result, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
