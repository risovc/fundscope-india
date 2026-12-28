#!/usr/bin/env python3
"""Deterministic financial math validator & WF6 investment grade calculator.

Eliminates LLM arithmetic errors by deterministically:
  1. Validating Balance Sheet identities (Assets ≈ Liabilities + Equity).
  2. Computing YoY growth, 2-year CAGRs, common-size % of assets, working-capital
     efficiency, cash conversion, leverage, tax divergence, and standalone-vs-
     consolidated divergence into `04b-computed-metrics.json`.
  3. Computing the exact weighted WF6 1-10 investment grade, enforcing Hard
     Forensic Veto (<= 4.0) and Partial/Low Data Confidence caps (<= 7.5), and
     assigning the official Action Band.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

PILLAR_WEIGHTS: dict[str, float] = {
    "financial_health": 0.25,
    "forensic_quality": 0.25,
    "valuation_risk_reward": 0.20,
    "business_peer_position": 0.15,
    "sentiment_catalysts": 0.15,
}


def load_json(path: Path) -> dict[str, Any]:
    with path.open("r", encoding="utf-8") as fh:
        return json.load(fh)


def save_json(path: Path, data: dict[str, Any]) -> None:
    with path.open("w", encoding="utf-8") as fh:
        json.dump(data, fh, indent=2, ensure_ascii=False)
        fh.write("\n")


def num(val: Any) -> float | None:
    if isinstance(val, bool) or val is None:
        return None
    if isinstance(val, (int, float)):
        return float(val)
    return None


def safe_div(a: float | None, b: float | None, scale: float = 1.0) -> float | None:
    if a is None or b is None or b == 0:
        return None
    return round((a / b) * scale, 2)


def pct_change(old: float | None, new: float | None) -> float | None:
    if old is None or new is None or old == 0:
        return None
    return round(((new - old) / abs(old)) * 100.0, 2)


def cagr_2y(y0: float | None, y2: float | None) -> float | None:
    if y0 is None or y2 is None or y0 <= 0 or y2 <= 0:
        return None
    return round((((y2 / y0) ** 0.5) - 1.0) * 100.0, 2)


def get_val(stmt: dict[str, Any], key: str, period: str) -> float | None:
    node = stmt.get(key)
    if not isinstance(node, dict):
        return None
    vals = node.get("values") or {}
    return num(vals.get(period))


def compute_financial_metrics(company_dir: Path) -> int:
    fin_path = company_dir / "04-financials.json"
    if not fin_path.exists():
        print(f"ERROR: {fin_path} not found.", file=sys.stderr)
        return 1

    fin = load_json(fin_path)
    stmts = fin.get("statements") or {}
    bs = stmts.get("balance_sheet") or {}
    inc = stmts.get("income_statement") or {}
    cf = stmts.get("cash_flow") or {}
    fys: list[str] = fin.get("fiscal_years") or []
    interim = fin.get("latest_interim_period")
    bs_periods = fys + ([interim] if interim else [])
    mode = fin.get("accounting_mode", "corporate")

    # 1. Balance sheet identity check
    identity_checks = {}
    for p in bs_periods:
        assets = get_val(bs, "total_assets", p)
        liab = get_val(bs, "total_liabilities", p)
        eq = get_val(bs, "total_equity", p)
        if assets is not None and liab is not None and eq is not None and assets != 0:
            diff = round(assets - (liab + eq), 2)
            diff_pct = round((abs(diff) / abs(assets)) * 100.0, 2)
            identity_checks[p] = {
                "assets": assets,
                "liabilities_plus_equity": round(liab + eq, 2),
                "diff": diff,
                "diff_pct": diff_pct,
                "balanced": diff_pct <= 1.5,
            }
        else:
            identity_checks[p] = {"balanced": None, "note": "Missing total_assets, total_liabilities, or total_equity"}

    # 2. Per-year ratios
    ratios_by_year: dict[str, dict[str, Any]] = {}
    for p in fys:
        rev = get_val(inc, "revenue", p)
        gp = get_val(inc, "gross_profit", p)
        ebit = get_val(inc, "operating_income", p)
        ebitda = get_val(inc, "ebitda", p)
        ni = get_val(inc, "net_income", p)
        pbt = get_val(inc, "pretax_income", p)
        tax = get_val(inc, "tax_expense", p)
        interest = get_val(inc, "interest_expense", p)
        other_inc = get_val(inc, "other_income", p)
        da = get_val(inc, "depreciation_amortization", p) or get_val(cf, "depreciation_amortization", p)

        ocf = get_val(cf, "operating_cash_flow", p)
        capex = get_val(cf, "capex", p)
        fcf = get_val(cf, "free_cash_flow", p)
        if fcf is None and ocf is not None and capex is not None:
            fcf = round(ocf - abs(capex), 2)
        cash_tax = get_val(cf, "cash_taxes_paid", p)

        assets = get_val(bs, "total_assets", p)
        eq = get_val(bs, "total_equity", p)
        cash = get_val(bs, "cash_and_equivalents", p)
        debt = get_val(bs, "total_debt", p)
        if debt is None:
            std = get_val(bs, "short_term_debt", p) or 0.0
            ltd = get_val(bs, "long_term_debt", p) or 0.0
            if get_val(bs, "short_term_debt", p) is not None or get_val(bs, "long_term_debt", p) is not None:
                debt = round(std + ltd, 2)
        net_debt = round(debt - cash, 2) if (debt is not None and cash is not None) else None

        ca = get_val(bs, "current_assets", p)
        cl = get_val(bs, "current_liabilities", p)
        ar = get_val(bs, "accounts_receivable", p)
        inv = get_val(bs, "inventory", p)
        ap = get_val(bs, "accounts_payable", p)
        cogs = get_val(inc, "cost_of_revenue", p)
        gw = get_val(bs, "goodwill_and_intangibles", p)
        cwip = get_val(bs, "cwip", p)

        ratios_by_year[p] = {
            "gross_margin_pct": safe_div(gp, rev, 100.0),
            "ebit_margin_pct": safe_div(ebit, rev, 100.0),
            "ebitda_margin_pct": safe_div(ebitda, rev, 100.0),
            "net_margin_pct": safe_div(ni, rev, 100.0),
            "other_income_pct_of_pbt": safe_div(other_inc, pbt, 100.0),
            "effective_tax_rate_pct": safe_div(tax, pbt, 100.0),
            "cash_tax_to_book_tax_pct": safe_div(cash_tax, tax, 100.0),
            "roe_pct": safe_div(ni, eq, 100.0),
            "roa_pct": safe_div(ni, assets, 100.0),
            "ocf_to_net_income_pct": safe_div(ocf, ni, 100.0) if (ni is not None and ni > 0) else None,
            "fcf_computed": fcf,
            "fcf_margin_pct": safe_div(fcf, rev, 100.0),
            "capex_to_da_x": safe_div(abs(capex) if capex is not None else None, abs(da) if da is not None else None),
            "goodwill_intangibles_pct_of_equity": safe_div(gw, eq, 100.0),
            "cwip_pct_of_assets": safe_div(cwip, assets, 100.0),
        }

        if mode == "corporate":
            ratios_by_year[p].update(
                {
                    "current_ratio_x": safe_div(ca, cl),
                    "debt_to_equity_x": safe_div(debt, eq),
                    "net_debt": net_debt,
                    "net_debt_to_equity_x": safe_div(net_debt, eq),
                    "net_debt_to_ebitda_x": safe_div(net_debt, ebitda),
                    "interest_coverage_x": safe_div(ebit, abs(interest) if interest is not None else None),
                    "dso_days": safe_div(ar, rev, 365.0),
                    "dio_days": safe_div(inv, cogs, 365.0),
                    "dpo_days": safe_div(ap, cogs, 365.0),
                }
            )

    # 3. Multi-year growth & forensic divergence signals
    growth: dict[str, Any] = {}
    signals: list[dict[str, Any]] = []
    if len(fys) >= 2:
        y_first, y_last = fys[0], fys[-1]
        tracked = [
            ("income_statement", "revenue"),
            ("income_statement", "net_income"),
            ("cash_flow", "operating_cash_flow"),
            ("balance_sheet", "total_assets"),
            ("balance_sheet", "total_debt"),
            ("balance_sheet", "accounts_receivable"),
            ("balance_sheet", "inventory"),
            ("balance_sheet", "goodwill_and_intangibles"),
            ("balance_sheet", "cwip"),
            ("income_statement", "diluted_shares"),
        ]
        for stmt_name, key in tracked:
            src = stmts.get(stmt_name) or {}
            v0 = get_val(src, key, y_first)
            v_last = get_val(src, key, y_last)
            yoy = pct_change(get_val(src, key, fys[-2]), v_last)
            total_chg = pct_change(v0, v_last)
            cagr = cagr_2y(v0, v_last) if len(fys) == 3 else None
            if v0 is not None or v_last is not None:
                growth[key] = {
                    f"{y_first}_to_{y_last}_pct": total_chg,
                    f"{fys[-2]}_to_{y_last}_yoy_pct": yoy,
                    "cagr_2y_pct": cagr,
                }

        rev_chg = (growth.get("revenue") or {}).get(f"{y_first}_to_{y_last}_pct")
        ar_chg = (growth.get("accounts_receivable") or {}).get(f"{y_first}_to_{y_last}_pct")
        inv_chg = (growth.get("inventory") or {}).get(f"{y_first}_to_{y_last}_pct")
        debt_chg = (growth.get("total_debt") or {}).get(f"{y_first}_to_{y_last}_pct")
        shares_chg = (growth.get("diluted_shares") or {}).get(f"{y_first}_to_{y_last}_pct")

        if mode == "corporate":
            if rev_chg is not None and ar_chg is not None and (ar_chg - rev_chg) >= 15.0:
                signals.append(
                    {
                        "signal": "Receivables outpacing revenue",
                        "detail": f"Receivables grew {ar_chg}% vs revenue {rev_chg}% ({y_first}-{y_last}).",
                    }
                )
            if rev_chg is not None and inv_chg is not None and (inv_chg - rev_chg) >= 15.0:
                signals.append(
                    {
                        "signal": "Inventory buildup vs revenue",
                        "detail": f"Inventory grew {inv_chg}% vs revenue {rev_chg}% ({y_first}-{y_last}).",
                    }
                )
            if debt_chg is not None and debt_chg >= 25.0:
                signals.append(
                    {
                        "signal": "Rapid debt expansion",
                        "detail": f"Total debt expanded {debt_chg}% from {y_first} to {y_last}.",
                    }
                )
        if shares_chg is not None and shares_chg >= 5.0:
            signals.append(
                {
                    "signal": "Equity dilution",
                    "detail": f"Diluted share count increased {shares_chg}% from {y_first} to {y_last}.",
                }
            )

        # Cumulative 3-year OCF vs Net Income check (corporate)
        if mode == "corporate":
            ocf_vals = [get_val(cf, "operating_cash_flow", p) for p in fys]
            ni_vals = [get_val(inc, "net_income", p) for p in fys]
            if all(v is not None for v in ocf_vals) and all(v is not None for v in ni_vals):
                cum_ocf = sum(ocf_vals)  # type: ignore[arg-type]
                cum_ni = sum(ni_vals)  # type: ignore[arg-type]
                if cum_ni > 0:
                    ratio = round((cum_ocf / cum_ni) * 100.0, 2)
                    growth["cumulative_3y_ocf_to_ni_pct"] = ratio
                    if ratio < 75.0:
                        signals.append(
                            {
                                "signal": "Weak cumulative cash conversion",
                                "detail": f"3-year cumulative OCF / Net Income is {ratio}% (<75%).",
                            }
                        )

    # 4. Consolidated vs Standalone divergence
    sc_div: dict[str, Any] = {"available": False}
    sc = stmts.get("standalone_comparison") or {}
    if sc.get("available"):
        cons = sc.get("consolidated") or {}
        stand = sc.get("standalone") or {}
        diffs = {}
        for k in set(cons.keys()) & set(stand.keys()):
            c_v, s_v = num(cons.get(k)), num(stand.get(k))
            if c_v is not None and s_v is not None and c_v != 0:
                diffs[k] = {
                    "consolidated": c_v,
                    "standalone": s_v,
                    "subsidiary_share_pct": round(((c_v - s_v) / abs(c_v)) * 100.0, 2),
                }
        sc_div = {"available": True, "fiscal_year": sc.get("fiscal_year"), "metrics": diffs}

    # 5. Common-size Balance Sheet (% of Total Assets)
    common_size_bs: dict[str, dict[str, float | None]] = {}
    for key, node in bs.items():
        if key == "total_assets" or not isinstance(node, dict):
            continue
        row: dict[str, float | None] = {}
        for p in bs_periods:
            row[p] = safe_div(get_val(bs, key, p), get_val(bs, "total_assets", p), 100.0)
        if any(v is not None for v in row.values()):
            common_size_bs[key] = row

    result = {
        "schema_version": "1.0",
        "company_name": fin.get("company_name"),
        "ticker": fin.get("ticker"),
        "accounting_mode": mode,
        "basis": fin.get("basis"),
        "fiscal_years": fys,
        "latest_interim_period": interim,
        "balance_sheet_identity_checks": identity_checks,
        "ratios_by_year": ratios_by_year,
        "multi_year_growth": growth,
        "common_size_bs_pct_of_assets": common_size_bs,
        "standalone_vs_consolidated": sc_div,
        "deterministic_forensic_leads": signals,
    }

    out_path = company_dir / "04b-computed-metrics.json"
    save_json(out_path, result)
    print(json.dumps(result, indent=2, ensure_ascii=False))
    return 0


def map_action_band(score: float) -> str:
    if score < 4.0:
        return "Avoid (1-3)"
    if score < 6.0:
        return "Watch (4-5)"
    if score < 8.0:
        return "Accumulate (6-7)"
    return "High Conviction (8-10)"


def _round_price(val: float) -> float:
    if abs(val) >= 1000:
        return float(round(val))
    if abs(val) >= 50:
        return round(val, 1)
    return round(val, 2)


def _implied_3y_cagr(current: float, target: float) -> float | None:
    if current <= 0 or target <= 0:
        return None
    return round((((target / current) ** (1.0 / 3.0)) - 1.0) * 100.0, 1)


def compute_target_price_0_3y(
    grade: dict[str, Any],
    ident: dict[str, Any],
    final_score: float,
    band: str,
    effective_conf: str,
    hard_veto: bool,
) -> dict[str, Any] | None:
    """Deterministically compute Bear/Base/Bull 0-3Y target prices and enforce grade-band guardrails."""
    price_obj = grade.get("price_at_research") or ident.get("price_at_research") or {}
    cur_price = num(price_obj.get("value"))
    currency = price_obj.get("currency") or ident.get("reporting_currency") or ""
    if cur_price is None or cur_price <= 0:
        return None

    raw_tp = grade.get("target_price_0_3y")
    tp = dict(raw_tp) if isinstance(raw_tp, dict) else {}
    method = str(tp.get("method") or "Forward Valuation Multiple (0-3 Yr)")
    metric_name = str(tp.get("metric_name") or "Normalized EPS")
    multiple_name = str(tp.get("multiple_name") or "P/E")
    start_metric = num(tp.get("starting_metric_normalized"))
    is_yield_method = "yield" in multiple_name.lower() or "yield" in method.lower()

    raw_scenarios = tp.get("scenarios") if isinstance(tp.get("scenarios"), dict) else {}

    # Default score-implied fallback multipliers if scenarios weren't provided
    score_base_up = max(-25.0, min(80.0, (final_score - 5.0) * 14.0))
    fallback_ups = {"bear": score_base_up - 28.0, "base": score_base_up, "bull": score_base_up + 32.0}

    scenarios: dict[str, dict[str, Any]] = {}
    for key in ("bear", "base", "bull"):
        sc_in = raw_scenarios.get(key) if isinstance(raw_scenarios.get(key), dict) else {}
        g_cagr = num(sc_in.get("growth_cagr_3y_pct"))
        proj_y3 = num(sc_in.get("projected_metric_y3"))
        exit_mult = num(sc_in.get("exit_multiple"))
        explicit_price = num(sc_in.get("raw_target_price")) or num(sc_in.get("target_price"))

        computed_y3 = proj_y3
        if start_metric is not None and start_metric > 0 and g_cagr is not None:
            # Clamp extreme growth inputs (-30% to +60% CAGR) to avoid overflow
            g_clamped = max(-30.0, min(60.0, g_cagr))
            computed_y3 = round(start_metric * ((1.0 + g_clamped / 100.0) ** 3), 2)

        raw_price: float | None = None
        if computed_y3 is not None and computed_y3 > 0 and exit_mult is not None and exit_mult > 0:
            if is_yield_method:
                raw_price = computed_y3 / (exit_mult / 100.0)
            else:
                raw_price = computed_y3 * exit_mult
        elif explicit_price is not None and explicit_price > 0:
            raw_price = explicit_price
        else:
            raw_price = cur_price * (1.0 + fallback_ups[key] / 100.0)

        # Keep raw target positive and finite
        raw_price = max(cur_price * 0.20, min(cur_price * 3.5, raw_price))
        scenarios[key] = {
            "growth_cagr_3y_pct": round(g_cagr, 1) if g_cagr is not None else None,
            "projected_metric_y3": round(computed_y3, 2) if computed_y3 is not None else None,
            "exit_multiple": round(exit_mult, 2) if exit_mult is not None else None,
            "raw_target_price": _round_price(raw_price),
            "target_price": _round_price(raw_price),
            "assumption": str(sc_in.get("assumption") or "").strip(),
        }

    guardrail_notes: list[str] = []

    # Determine Grade-Band Guardrails for Base Target upside (%)
    if hard_veto:
        min_up, max_up = -50.0, 0.0
        band_label = "Hard Forensic Veto (<= 0% upside)"
    elif final_score < 4.0:
        min_up, max_up = -60.0, -5.0
        band_label = f"{band} (<= -5%)"
    elif final_score < 6.0:
        min_up, max_up = -10.0, 15.0
        band_label = f"{band} (-10% to +15%)"
    elif final_score < 8.0:
        min_up, max_up = 15.0, 55.0
        band_label = f"{band} (+15% to +55%)"
    else:
        min_up, max_up = 35.0, 120.0
        band_label = f"{band} (+35% to +120%)"

    if effective_conf != "High" and max_up > 45.0:
        max_up = 45.0
        guardrail_notes.append(f"Data Confidence ({effective_conf}) caps Base Target upside at +45%.")

    raw_base_price = scenarios["base"]["raw_target_price"]
    raw_base_up = round(((raw_base_price / cur_price) - 1.0) * 100.0, 1)
    adj_base_up = max(min_up, min(max_up, raw_base_up))
    adj_base_price = _round_price(cur_price * (1.0 + adj_base_up / 100.0))

    if abs(adj_base_up - raw_base_up) >= 0.5:
        guardrail_notes.append(
            f"Base target adjusted from {currency} {raw_base_price:g} ({raw_base_up:+.1f}%) "
            f"to {currency} {adj_base_price:g} ({adj_base_up:+.1f}%) to stay consistent with {band_label}."
        )
    scenarios["base"]["target_price"] = adj_base_price

    # Sanity ordering: strictly Bear < Base < Bull
    bear_p = scenarios["bear"]["target_price"]
    bull_p = scenarios["bull"]["target_price"]
    if bear_p >= adj_base_price * 0.94:
        bear_p = _round_price(max(cur_price * 0.25, adj_base_price * 0.80))
        scenarios["bear"]["target_price"] = bear_p
        guardrail_notes.append("Bear case normalized below Base target for realistic downside dispersion.")
    if bull_p <= adj_base_price * 1.06:
        bull_p = _round_price(min(cur_price * 2.80, adj_base_price * 1.25))
        scenarios["bull"]["target_price"] = bull_p
        guardrail_notes.append("Bull case normalized above Base target for realistic upside dispersion.")
    if bull_p > cur_price * 2.80:
        bull_p = _round_price(cur_price * 2.80)
        scenarios["bull"]["target_price"] = bull_p
        guardrail_notes.append("Bull case capped at +180% over 3 years to prevent extreme extrapolation.")

    for key in ("bear", "base", "bull"):
        p = scenarios[key]["target_price"]
        scenarios[key]["upside_pct"] = round(((p / cur_price) - 1.0) * 100.0, 1)
        scenarios[key]["implied_3y_cagr_pct"] = _implied_3y_cagr(cur_price, p)

    bear_up = scenarios["bear"]["upside_pct"]
    bull_up = scenarios["bull"]["upside_pct"]
    rr_ratio = round(max(0.0, bull_up) / abs(bear_up), 2) if (bear_up is not None and bear_up < -1.0) else None

    return {
        "currency": currency,
        "current_price": _round_price(cur_price),
        "method": method,
        "metric_name": metric_name,
        "multiple_name": multiple_name,
        "starting_metric_normalized": round(start_metric, 2) if start_metric is not None else None,
        "normalization_note": str(tp.get("normalization_note") or "").strip(),
        "scenarios": scenarios,
        "raw_base_target": raw_base_price,
        "base_target": scenarios["base"]["target_price"],
        "base_upside_pct": scenarios["base"]["upside_pct"],
        "base_implied_3y_cagr_pct": scenarios["base"]["implied_3y_cagr_pct"],
        "risk_reward_ratio": rr_ratio,
        "guardrail_notes": guardrail_notes,
    }


def compute_wf6_score(company_dir: Path) -> int:
    grade_path = company_dir / "06-investment-grade.json"
    if not grade_path.exists():
        print(f"ERROR: {grade_path} not found.", file=sys.stderr)
        return 1

    grade = load_json(grade_path)
    forensic = load_json(company_dir / "05-forensic.json") if (company_dir / "05-forensic.json").exists() else {}
    fin = load_json(company_dir / "04-financials.json") if (company_dir / "04-financials.json").exists() else {}
    ident = load_json(company_dir / "01-identify.json") if (company_dir / "01-identify.json").exists() else {}

    scorecard = grade.get("scorecard") or {}
    weighted_sum = 0.0
    for pillar, weight in PILLAR_WEIGHTS.items():
        entry = scorecard.get(pillar) or {}
        score = num(entry.get("score"))
        if score is None or not (1.0 <= score <= 10.0):
            print(f"ERROR: Invalid or missing score for pillar '{pillar}'.", file=sys.stderr)
            return 2
        entry["weight"] = weight
        scorecard[pillar] = entry
        weighted_sum += score * weight

    raw_score = round(weighted_sum, 2)
    final_score = raw_score
    caps: list[str] = []
    hard_veto = forensic.get("hard_veto_triggered") is True

    # Rule 1: Hard Forensic Veto
    if hard_veto:
        if final_score > 4.0:
            final_score = 4.0
        reason = forensic.get("hard_veto_reason") or "Critical forensic red flag in Workflow 5"
        caps.append(f"Hard Forensic Veto (capped <= 4.0): {reason}")

    # Rule 2: Data Confidence Cap
    conf_levels = [c for c in (ident.get("data_confidence"), fin.get("data_confidence"), grade.get("data_confidence")) if c]
    if "Low" in conf_levels:
        effective_conf = "Low"
    elif "Partial" in conf_levels:
        effective_conf = "Partial"
    else:
        effective_conf = "High"

    if effective_conf != "High" and final_score > 7.5:
        final_score = 7.5
        caps.append(f"Data Confidence Cap (capped <= 7.5): Data confidence is '{effective_conf}'")

    final_score_rounded = round(final_score, 1)
    band = map_action_band(final_score_rounded)

    # Rule 3: Deterministic 0-3 Year Target Price & Grade-Consistency Guardrails
    tp_computed = compute_target_price_0_3y(
        grade=grade,
        ident=ident,
        final_score=final_score_rounded,
        band=band,
        effective_conf=effective_conf,
        hard_veto=hard_veto,
    )

    grade["scorecard"] = scorecard
    grade["raw_weighted_score"] = round(raw_score, 1)
    grade["caps_applied"] = caps
    grade["final_score"] = final_score_rounded
    grade["action_band"] = band
    grade["data_confidence"] = effective_conf
    if tp_computed is not None:
        grade["target_price_0_3y"] = tp_computed
    save_json(grade_path, grade)

    summary = {
        "company_name": grade.get("company_name"),
        "ticker": grade.get("ticker"),
        "raw_weighted_score": grade["raw_weighted_score"],
        "caps_applied": caps,
        "final_score": final_score_rounded,
        "action_band": band,
        "data_confidence": effective_conf,
        "target_price_0_3y": {
            "base_target": tp_computed["base_target"],
            "base_upside_pct": tp_computed["base_upside_pct"],
            "base_implied_3y_cagr_pct": tp_computed["base_implied_3y_cagr_pct"],
            "guardrail_notes": tp_computed["guardrail_notes"],
        } if tp_computed else None,
    }
    print(json.dumps(summary, indent=2, ensure_ascii=False))
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Deterministic financial math & WF6 score calculator")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_fin = sub.add_parser("financials", help="Validate 04-financials.json & write 04b-computed-metrics.json")
    p_fin.add_argument("company_dir")

    p_score = sub.add_parser("score", help="Deterministically compute WF6 final score, caps & action band")
    p_score.add_argument("company_dir")

    args = parser.parse_args()
    if args.cmd == "financials":
        return compute_financial_metrics(Path(args.company_dir))
    if args.cmd == "score":
        return compute_wf6_score(Path(args.company_dir))
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
