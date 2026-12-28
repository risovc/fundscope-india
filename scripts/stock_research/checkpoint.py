#!/usr/bin/env python3
"""Manage equity research company checkpoints, validation, and partial refreshes.

Standard-library-only Python 3 script. Works across Antigravity, VS Code,
Claude Code, Codex, and any local terminal without pip dependencies.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import re
import sys
from pathlib import Path
from typing import Any

WORKFLOW_FILES: dict[str, tuple[str, str]] = {
    "01": ("01-identify.json", "01-identify.md"),
    "02": ("02-peers.json", "02-peers.md"),
    "03": ("03-news-sentiment.json", "03-news-sentiment.md"),
    "04": ("04-financials.json", "04-financials.md"),
    "05": ("05-forensic.json", "05-forensic.md"),
    "06": ("06-investment-grade.json", "06-investment-grade.md"),
    "07": ("report.html", "report.md"),
}

VALID_ACCOUNTING_MODES = {"corporate", "bank_nbfc", "insurance", "reit"}
VALID_CONFIDENCE = {"High", "Partial", "Low"}
VALID_SENTIMENT = {"Positive", "Negative", "Mixed"}
VALID_POLARITY = {"Red Flag", "Yellow Watch", "Hidden Strength"}
VALID_SEVERITY = {"Critical", "High", "Medium", "Low"}


def utc_now() -> str:
    return dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def slugify(text: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")
    return slug or "company"


def load_json(path: Path) -> dict[str, Any]:
    with path.open("r", encoding="utf-8") as fh:
        return json.load(fh)


def save_json(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8") as fh:
        json.dump(data, fh, indent=2, ensure_ascii=False)
        fh.write("\n")


def init_workspace(
    slug: str,
    company_name: str,
    output_root: Path,
    ticker: str = "",
    exchange: str = "",
    accounting_mode: str = "corporate",
) -> Path:
    clean_slug = slugify(slug)
    company_dir = output_root / clean_slug
    company_dir.mkdir(parents=True, exist_ok=True)
    (company_dir / "raw").mkdir(exist_ok=True)

    state_path = company_dir / "state.json"
    if state_path.exists():
        state = load_json(state_path)
        if company_name:
            state["company_name"] = company_name
        if ticker:
            state["ticker"] = ticker
        if exchange:
            state["primary_exchange"] = exchange
        if accounting_mode in VALID_ACCOUNTING_MODES:
            state["accounting_mode"] = accounting_mode
        state["updated_at"] = utc_now()
    else:
        state = {
            "schema_version": "1.0",
            "slug": clean_slug,
            "company_name": company_name,
            "ticker": ticker,
            "primary_exchange": exchange,
            "accounting_mode": accounting_mode if accounting_mode in VALID_ACCOUNTING_MODES else "corporate",
            "output_dir": str(company_dir),
            "confirmed_after_wf1": False,
            "created_at": utc_now(),
            "updated_at": utc_now(),
            "workflows": {k: {"status": "pending"} for k in WORKFLOW_FILES},
        }
    save_json(state_path, state)
    return company_dir


def validate_step_json(step: str, data: dict[str, Any]) -> list[str]:
    errors: list[str] = []
    if not isinstance(data, dict):
        return ["Root JSON value must be an object."]

    for req in ("schema_version", "as_of_date"):
        if not data.get(req):
            errors.append(f"Missing required field: '{req}'")

    if step == "01":
        for req in ("company_name", "primary_exchange", "ticker", "reporting_currency", "industry"):
            if not data.get(req):
                errors.append(f"WF1 missing required field: '{req}'")
        if data.get("accounting_mode") not in VALID_ACCOUNTING_MODES:
            errors.append(f"WF1 'accounting_mode' must be one of {sorted(VALID_ACCOUNTING_MODES)}")
        if data.get("data_confidence") not in VALID_CONFIDENCE:
            errors.append(f"WF1 'data_confidence' must be one of {sorted(VALID_CONFIDENCE)}")
        if not isinstance(data.get("founders"), list):
            errors.append("WF1 'founders' must be a list of names (or ['Not disclosed']).")

    elif step == "02":
        peers = data.get("peers")
        if not isinstance(peers, list) or not (3 <= len(peers) <= 5):
            errors.append("WF2 'peers' must contain between 3 and 5 direct peers.")
        else:
            for idx, peer in enumerate(peers):
                for req in ("name", "business_model_overlap", "key_differences"):
                    if not peer.get(req):
                        errors.append(f"WF2 peers[{idx}] missing '{req}'")
        if not data.get("positioning_summary"):
            errors.append("WF2 missing 'positioning_summary'")

    elif step == "03":
        if data.get("overall_sentiment") not in VALID_SENTIMENT:
            errors.append(f"WF3 'overall_sentiment' must be one of {sorted(VALID_SENTIMENT)}")
        for req in ("window_start_date", "window_end_date", "sentiment_summary"):
            if not data.get(req):
                errors.append(f"WF3 missing '{req}'")
        items = data.get("items")
        if not isinstance(items, list):
            errors.append("WF3 'items' must be a list.")
        else:
            start = data.get("window_start_date", "")
            end = data.get("window_end_date", "")
            for idx, item in enumerate(items):
                for req in ("date", "headline", "sentiment", "summary", "url"):
                    if not item.get(req):
                        errors.append(f"WF3 items[{idx}] missing '{req}'")
                if item.get("sentiment") not in VALID_SENTIMENT:
                    errors.append(f"WF3 items[{idx}] invalid sentiment '{item.get('sentiment')}'")
                d = str(item.get("date", ""))
                if start and end and re.match(r"^\d{4}-\d{2}-\d{2}$", d):
                    if d < start or d > end:
                        errors.append(
                            f"WF3 items[{idx}] date {d} is outside 3-month window [{start}, {end}]"
                        )
        if not isinstance(data.get("dominant_narratives"), list):
            errors.append("WF3 'dominant_narratives' must be a list.")

    elif step == "04":
        if data.get("accounting_mode") not in VALID_ACCOUNTING_MODES:
            errors.append(f"WF4 'accounting_mode' must be one of {sorted(VALID_ACCOUNTING_MODES)}")
        if data.get("basis") not in {"Consolidated", "Standalone"}:
            errors.append("WF4 'basis' must be 'Consolidated' or 'Standalone'")
        fys = data.get("fiscal_years")
        if not isinstance(fys, list) or len(fys) < 1:
            errors.append("WF4 'fiscal_years' must be a non-empty list (target: 3 fiscal years).")
        stmts = data.get("statements")
        if not isinstance(stmts, dict):
            errors.append("WF4 'statements' must be an object.")
        else:
            for key in ("balance_sheet", "income_statement", "cash_flow"):
                if not isinstance(stmts.get(key), dict) or not stmts.get(key):
                    errors.append(f"WF4 statements.{key} must be a non-empty object.")
        for key in ("positive_points", "negative_points"):
            pts = data.get(key)
            if not isinstance(pts, list) or len(pts) < 1:
                errors.append(f"WF4 '{key}' must be a non-empty list.")
            else:
                for idx, pt in enumerate(pts):
                    for req in ("title", "detail", "evidence"):
                        if not pt.get(req):
                            errors.append(f"WF4 {key}[{idx}] missing '{req}'")
        if data.get("data_confidence") not in VALID_CONFIDENCE:
            errors.append(f"WF4 'data_confidence' must be one of {sorted(VALID_CONFIDENCE)}")

    elif step == "05":
        if not isinstance(data.get("hard_veto_triggered"), bool):
            errors.append("WF5 'hard_veto_triggered' must be a boolean.")
        findings = data.get("findings")
        if not isinstance(findings, list) or len(findings) < 1:
            errors.append("WF5 'findings' must contain at least 1 statement-grounded finding.")
        else:
            for idx, f in enumerate(findings):
                for req in ("id", "title", "polarity", "severity", "statement_grounding", "materiality", "novelty_verification", "analysis"):
                    if f.get(req) is None:
                        errors.append(f"WF5 findings[{idx}] missing '{req}'")
                if f.get("polarity") not in VALID_POLARITY:
                    errors.append(f"WF5 findings[{idx}] invalid polarity")
                if f.get("severity") not in VALID_SEVERITY:
                    errors.append(f"WF5 findings[{idx}] invalid severity")
                nv = f.get("novelty_verification") or {}
                if nv.get("not_in_wf4_confirmed") is not True:
                    errors.append(f"WF5 findings[{idx}] must set novelty_verification.not_in_wf4_confirmed = true")
        if not isinstance(data.get("exclusion_ledger"), list) or len(data.get("exclusion_ledger", [])) < 1:
            errors.append("WF5 'exclusion_ledger' must document excluded WF4/WF3 topics.")

    elif step == "06":
        sc = data.get("scorecard")
        required_pillars = (
            "financial_health",
            "forensic_quality",
            "valuation_risk_reward",
            "business_peer_position",
            "sentiment_catalysts",
        )
        if not isinstance(sc, dict):
            errors.append("WF6 missing 'scorecard' object.")
        else:
            for pillar in required_pillars:
                entry = sc.get(pillar)
                if not isinstance(entry, dict):
                    errors.append(f"WF6 scorecard missing pillar '{pillar}'")
                else:
                    score = entry.get("score")
                    if not isinstance(score, (int, float)) or not (1 <= score <= 10):
                        errors.append(f"WF6 scorecard.{pillar}.score must be between 1 and 10.")
                    if not entry.get("rationale"):
                        errors.append(f"WF6 scorecard.{pillar} missing 'rationale'")
        for req in ("executive_verdict", "bull_case", "bear_case", "catalysts_0_3y", "thesis_breakers", "disclaimer"):
            if not data.get(req):
                errors.append(f"WF6 missing '{req}'")

    return errors


def mark_step(company_dir: Path, step: str, status: str = "done") -> int:
    if step not in WORKFLOW_FILES:
        print(f"ERROR: Unknown step '{step}'. Valid: {sorted(WORKFLOW_FILES)}", file=sys.stderr)
        return 1

    state_path = company_dir / "state.json"
    if not state_path.exists():
        print(f"ERROR: state.json not found in {company_dir}. Run init first.", file=sys.stderr)
        return 1

    primary_file, md_file = WORKFLOW_FILES[step]
    primary_path = company_dir / primary_file
    if status == "done" and not primary_path.exists():
        print(f"ERROR: Expected output file {primary_path} does not exist.", file=sys.stderr)
        return 1

    state = load_json(state_path)
    meta: dict[str, Any] = {
        "status": status,
        "file": primary_file,
        "markdown": md_file if (company_dir / md_file).exists() else None,
        "updated_at": utc_now(),
    }

    if status == "done" and primary_file.endswith(".json"):
        data = load_json(primary_path)
        errors = validate_step_json(step, data)
        if errors:
            print(f"VALIDATION FAILED for step {step} ({primary_file}):", file=sys.stderr)
            for err in errors:
                print(f"  - {err}", file=sys.stderr)
            return 2
        meta["as_of_date"] = data.get("as_of_date")
        if data.get("data_confidence"):
            meta["data_confidence"] = data.get("data_confidence")
        if step == "01":
            state["company_name"] = data.get("company_name", state.get("company_name"))
            state["ticker"] = data.get("ticker", state.get("ticker"))
            state["primary_exchange"] = data.get("primary_exchange", state.get("primary_exchange"))
            state["accounting_mode"] = data.get("accounting_mode", state.get("accounting_mode"))

    state.setdefault("workflows", {})[step] = meta
    state["updated_at"] = utc_now()
    save_json(state_path, state)
    print(f"OK: Step {step} marked '{status}' in {state_path}")
    return 0


def confirm_wf1(company_dir: Path) -> int:
    state_path = company_dir / "state.json"
    if not state_path.exists():
        print(f"ERROR: state.json not found in {company_dir}", file=sys.stderr)
        return 1
    state = load_json(state_path)
    state["confirmed_after_wf1"] = True
    state["updated_at"] = utc_now()
    save_json(state_path, state)
    print(f"OK: Workflow 1 confirmation recorded for {state.get('company_name')} ({state.get('ticker')})")
    return 0


def partial_refresh(company_dir: Path) -> int:
    """Mark price/news/score/report stale while preserving peers & 3-year filings."""
    state_path = company_dir / "state.json"
    if not state_path.exists():
        print(f"ERROR: state.json not found in {company_dir}", file=sys.stderr)
        return 1
    state = load_json(state_path)
    for step in ("01", "03", "06", "07"):
        entry = state.setdefault("workflows", {}).get(step, {})
        entry["status"] = "stale_refresh"
        entry["marked_stale_at"] = utc_now()
        state["workflows"][step] = entry
    state["updated_at"] = utc_now()
    save_json(state_path, state)
    print(
        f"OK: Partial refresh prepared for {company_dir}. "
        "Re-run WF1 (price/valuation refresh) -> WF3 (last 3m news) -> WF6 (grade) -> WF7 (report). "
        "Preserved: WF2 (peers), WF4 (3-yr financials), WF5 (forensic deep dive)."
    )
    return 0


def show_status(company_dir: Path) -> int:
    state_path = company_dir / "state.json"
    if not state_path.exists():
        print(json.dumps({"exists": False, "company_dir": str(company_dir)}, indent=2))
        return 0
    state = load_json(state_path)
    print(json.dumps(state, indent=2, ensure_ascii=False))
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Equity Research Checkpoint Manager")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_init = sub.add_parser("init", help="Initialize or update a company research folder")
    p_init.add_argument("--slug", required=True, help="Directory slug (e.g. infosys-nse or aapl-nasdaq)")
    p_init.add_argument("--company", default="", help="Company display name")
    p_init.add_argument("--ticker", default="", help="Ticker symbol")
    p_init.add_argument("--exchange", default="", help="Primary exchange")
    p_init.add_argument("--mode", default="corporate", choices=sorted(VALID_ACCOUNTING_MODES))
    p_init.add_argument("--output-root", default="research", help="Root folder for company dossiers")

    p_val = sub.add_parser("validate", help="Validate a step JSON and mark it done in state.json")
    p_val.add_argument("company_dir", help="Path to company research folder")
    p_val.add_argument("--step", required=True, choices=sorted(WORKFLOW_FILES))
    p_val.add_argument("--status", default="done", choices=["done", "pending", "stale_refresh", "failed"])

    p_conf = sub.add_parser("confirm-wf1", help="Record user confirmation after Workflow 1")
    p_conf.add_argument("company_dir")

    p_ref = sub.add_parser("partial-refresh", help="Mark WF1/WF3/WF6/WF7 stale for fast refresh")
    p_ref.add_argument("company_dir")

    p_stat = sub.add_parser("status", help="Print checkpoint state.json")
    p_stat.add_argument("company_dir")

    args = parser.parse_args()
    if args.cmd == "init":
        company_dir = init_workspace(
            slug=args.slug,
            company_name=args.company,
            output_root=Path(args.output_root),
            ticker=args.ticker,
            exchange=args.exchange,
            accounting_mode=args.mode,
        )
        print(json.dumps({"company_dir": str(company_dir), "state_file": str(company_dir / "state.json")}, indent=2))
        return 0
    if args.cmd == "validate":
        return mark_step(Path(args.company_dir), args.step, args.status)
    if args.cmd == "confirm-wf1":
        return confirm_wf1(Path(args.company_dir))
    if args.cmd == "partial-refresh":
        return partial_refresh(Path(args.company_dir))
    if args.cmd == "status":
        return show_status(Path(args.company_dir))
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
