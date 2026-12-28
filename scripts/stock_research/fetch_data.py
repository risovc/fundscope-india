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
        annual: dict[str, tuple[str, float]] = {}
        latest_q: tuple[str, str, float] | None = None
        for row in entries:
            form = str(row.get("form", ""))
            fp = str(row.get("fp", ""))
            val = row.get("val")
            end = str(row.get("end", ""))
            fy = row.get("fy")
            if val is None or not end:
                continue
            # Filter full-year vs instant for 10-K
            if form in {"10-K", "20-F", "40-F"} and fp == "FY" and fy:
                if statement_kind != "balance_sheet":
                    start = str(row.get("start", ""))
                    if start:
                        try:
                            days = (dt.date.fromisoformat(end) - dt.date.fromisoformat(start)).days
                            if days < 300:
                                continue
                        except ValueError:
                            pass
                fy_label = f"FY{fy}"
                prev = annual.get(fy_label)
                filed = str(row.get("filed", ""))
                if prev is None or filed >= prev[0]:
                    annual[fy_label] = (filed, float(val))
            elif statement_kind == "balance_sheet" and form in {"10-Q", "6-K"}:
                filed = str(row.get("filed", ""))
                if latest_q is None or end > latest_q[0] or (end == latest_q[0] and filed > latest_q[1]):
                    latest_q = (end, filed, float(val))
        if annual:
            sorted_fys = sorted(annual.keys())[-3:]
            values = {k: annual[k][1] for k in sorted_fys}
            interim = {"end_date": latest_q[0], "value": latest_q[2]} if latest_q else None
            return {"tag": tag, "unit": unit_key, "values": values, "latest_interim": interim}
    return {"tag": None, "unit": None, "values": {}, "latest_interim": None}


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


def main() -> int:
    parser = argparse.ArgumentParser(description="Zero-auth public financial data fetcher")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_search = sub.add_parser("search", help="Search company tickers across exchanges")
    p_search.add_argument("query")

    p_quote = sub.add_parser("quote", help="Fetch latest market price & quote metadata from Yahoo Finance")
    p_quote.add_argument("symbol", help="Yahoo symbol e.g. INFY.NS, AAPL, RELIANCE.NS")

    p_sec = sub.add_parser("sec-financials", help="Fetch Tier-1 3-year XBRL financials from SEC EDGAR (US)")
    p_sec.add_argument("ticker", help="US ticker e.g. AAPL, MSFT")

    p_ind = sub.add_parser("india-financials", help="Fetch Tier-2 consolidated/standalone tables from Screener.in (India)")
    p_ind.add_argument("symbol", help="NSE/BSE symbol e.g. INFY, HDFCBANK, TCS")
    p_ind.add_argument("--basis", default="consolidated", choices=["consolidated", "standalone"])

    p_news = sub.add_parser("news", help="Fetch recent news within lookback window (default 90 days)")
    p_news.add_argument("company_name")
    p_news.add_argument("--days", type=int, default=90)

    args = parser.parse_args()
    if args.cmd == "search":
        result = multi_market_search(args.query)
    elif args.cmd == "quote":
        result = yahoo_chart_quote(args.symbol)
    elif args.cmd == "sec-financials":
        result = sec_edgar_financials(args.ticker)
    elif args.cmd == "india-financials":
        result = screener_india_fetch(args.symbol, basis=args.basis)
    elif args.cmd == "news":
        result = google_news_rss(args.company_name, days=args.days)
    else:
        return 1

    print(json.dumps(result, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
