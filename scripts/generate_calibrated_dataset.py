#!/usr/bin/env python3
"""
Generate a transparent, calibrated Indian Mutual Fund Research Dataset (2013-2026)
for offline/instant deployment and engine verification.

When online (locally or via GitHub Actions), run `scripts/sync_amfi.py` to
overwrite `data/mf-universe.json` with 100% live AMFI / mfapi.in historical NAVs.
"""

from __future__ import annotations

import json
import math
import os
import random
from datetime import date

OUT_PATH = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    "data",
    "mf-universe.json",
)


def month_dates(start_year: int, start_month: int, end_year: int, end_month: int) -> list[str]:
    dates = []
    y, m = start_year, start_month
    while (y, m) <= (end_year, end_month):
        dates.append(f"{y:04d}-{m:02d}-01")
        m += 1
        if m > 12:
            m = 1
            y += 1
    return dates


def regime_monthly_returns(dates: list[str], rng: random.Random) -> dict[str, list[float]]:
    """
    Calibrated monthly return series reflecting real Indian market macro regimes
    from Jan 2013 through Oct 2026:
      - 2013: Taper tantrum volatility
      - 2014: Election & reform rally
      - 2015-2016: China/NPA/Demonetization sideways chop
      - 2017: Domestic liquidity mid/smallcap boom
      - 2018-2019: IL&FS crisis, large-cap narrow rally, severe mid/smallcap bear
      - Feb-Mar 2020: COVID crash (-25% to -35%)
      - Apr 2020-Oct 2021: Massive liquidity V-recovery
      - Nov 2021-Jun 2022: Global rate hike drawdown
      - Jul 2022-Sep 2024: India capex / mid & smallcap bull cycle
      - Oct 2024-Mar 2025: Earnings slowdown & FII outflow correction
      - Apr 2025-Oct 2026: Broadening recovery & consolidation
    """
    # Factors: large_mkt, smid_spread, value_minus_growth, momentum_factor, rate_shock
    factors: dict[str, list[float]] = {
        "large": [],
        "smid": [],
        "small_extra": [],
        "value": [],
        "momentum": [],
        "quality": [],
        "debt_short": [],
        "liquid": [],
        "arb": [],
    }

    for dt in dates:
        y = int(dt[:4])
        m = int(dt[5:7])
        ym = y * 100 + m

        # Baseline monthly drift + volatility by regime
        if ym <= 201308:
            l_mu, l_sd = 0.001, 0.042
            sm_mu, sm_sd = -0.012, 0.040
            se_mu = -0.008
            v_mu, m_mu, q_mu = -0.004, 0.002, 0.005
            d_mu, liq_mu = 0.0068, 0.0066
        elif ym <= 201412:
            l_mu, l_sd = 0.021, 0.036
            sm_mu, sm_sd = 0.018, 0.038
            se_mu = 0.012
            v_mu, m_mu, q_mu = 0.006, 0.009, 0.002
            d_mu, liq_mu = 0.0074, 0.0068
        elif ym <= 201612:
            l_mu, l_sd = 0.002, 0.038
            sm_mu, sm_sd = 0.005, 0.032
            se_mu = 0.002
            v_mu, m_mu, q_mu = -0.002, 0.004, 0.003
            d_mu, liq_mu = 0.0069, 0.0059
        elif ym <= 201712:
            l_mu, l_sd = 0.022, 0.024
            sm_mu, sm_sd = 0.014, 0.028
            se_mu = 0.011
            v_mu, m_mu, q_mu = 0.003, 0.011, 0.002
            d_mu, liq_mu = 0.0058, 0.0052
        elif ym <= 201912:
            # 2018-19: Large caps held up, mid/small caps bled heavily; quality outperformed value
            l_mu, l_sd = 0.008, 0.036
            sm_mu, sm_sd = -0.014, 0.035
            se_mu = -0.013
            v_mu, m_mu, q_mu = -0.009, 0.001, 0.008
            d_mu, liq_mu = 0.0062, 0.0054
        elif ym == 202002:
            l_mu, l_sd = -0.062, 0.010
            sm_mu, sm_sd = -0.018, 0.010
            se_mu = -0.015
            v_mu, m_mu, q_mu = -0.010, -0.006, 0.010
            d_mu, liq_mu = 0.0055, 0.0045
        elif ym == 202003:
            l_mu, l_sd = -0.232, 0.012
            sm_mu, sm_sd = -0.065, 0.012
            se_mu = -0.045
            v_mu, m_mu, q_mu = -0.025, -0.015, 0.035
            d_mu, liq_mu = 0.0020, 0.0042
        elif ym <= 202110:
            l_mu, l_sd = 0.034, 0.038
            sm_mu, sm_sd = 0.018, 0.032
            se_mu = 0.016
            v_mu, m_mu, q_mu = 0.010, 0.012, -0.002
            d_mu, liq_mu = 0.0045, 0.0030
        elif ym <= 202206:
            l_mu, l_sd = -0.014, 0.040
            sm_mu, sm_sd = -0.008, 0.032
            se_mu = -0.010
            v_mu, m_mu, q_mu = 0.008, -0.010, 0.004
            d_mu, liq_mu = 0.0032, 0.0036
        elif ym <= 202409:
            l_mu, l_sd = 0.018, 0.030
            sm_mu, sm_sd = 0.014, 0.030
            se_mu = 0.012
            v_mu, m_mu, q_mu = 0.007, 0.011, -0.002
            d_mu, liq_mu = 0.0060, 0.0056
        elif ym <= 202503:
            # 2024-25 correction: smallcaps & momentum hit harder
            l_mu, l_sd = -0.018, 0.034
            sm_mu, sm_sd = -0.016, 0.034
            se_mu = -0.018
            v_mu, m_mu, q_mu = -0.003, -0.015, 0.009
            d_mu, liq_mu = 0.0062, 0.0057
        else:
            l_mu, l_sd = 0.012, 0.028
            sm_mu, sm_sd = 0.004, 0.026
            se_mu = 0.002
            v_mu, m_mu, q_mu = 0.003, 0.004, 0.003
            d_mu, liq_mu = 0.0059, 0.0053

        factors["large"].append(rng.gauss(l_mu, l_sd))
        factors["smid"].append(rng.gauss(sm_mu, sm_sd))
        factors["small_extra"].append(rng.gauss(se_mu, 0.024))
        factors["value"].append(rng.gauss(v_mu, 0.016))
        factors["momentum"].append(rng.gauss(m_mu, 0.018))
        factors["quality"].append(rng.gauss(q_mu, 0.012))
        factors["debt_short"].append(rng.gauss(d_mu, 0.0032))
        factors["liquid"].append(max(0.0022, rng.gauss(liq_mu, 0.0004)))
        factors["arb"].append(max(0.0018, rng.gauss(liq_mu + 0.0002, 0.0011)))

    return factors


def cum_nav(returns: list[float], start_idx: int = 0, end_idx: int | None = None, base: float = 10.0) -> list[float | None]:
    n = len(returns)
    if end_idx is None:
        end_idx = n - 1
    out: list[float | None] = [None] * n
    val = base
    for i in range(start_idx, end_idx + 1):
        if i == start_idx:
            out[i] = round(val, 4)
        else:
            val *= max(0.2, 1.0 + returns[i])
            out[i] = round(val, 4)
    return out


def build_dataset() -> dict:
    rng = random.Random(20261126)
    dates = month_dates(2013, 1, 2026, 10)
    n = len(dates)
    f = regime_monthly_returns(dates, rng)

    # Category TRI Benchmarks (net 0 TER pure Total Return Indices)
    bench_rets = {
        "NIFTY50_TRI": [f["large"][i] for i in range(n)],
        "NIFTY500_TRI": [f["large"][i] + 0.30 * f["smid"][i] for i in range(n)],
        "NIFTY_MID150_TRI": [f["large"][i] + 0.95 * f["smid"][i] for i in range(n)],
        "NIFTY_SMALL250_TRI": [f["large"][i] + 1.10 * f["smid"][i] + 0.85 * f["small_extra"][i] for i in range(n)],
        "CRISIL_HYBRID_65_35": [0.65 * (f["large"][i] + 0.2 * f["smid"][i]) + 0.35 * f["debt_short"][i] for i in range(n)],
        "CRISIL_SHORT_DEBT": [f["debt_short"][i] for i in range(n)],
        "NIFTY_LIQUID_IDX": [f["liquid"][i] for i in range(n)],
    }

    benchmarks = {}
    bench_meta = {
        "NIFTY50_TRI": ("Nifty 50 TRI", "Large Cap"),
        "NIFTY500_TRI": ("Nifty 500 TRI", "Flexi Cap"),
        "NIFTY_MID150_TRI": ("Nifty Midcap 150 TRI", "Mid Cap"),
        "NIFTY_SMALL250_TRI": ("Nifty Smallcap 250 TRI", "Small Cap"),
        "CRISIL_HYBRID_65_35": ("CRISIL Hybrid 35+65 Aggressive", "Hybrid / BAF"),
        "CRISIL_SHORT_DEBT": ("CRISIL Short Duration Debt", "Short Duration Debt"),
        "NIFTY_LIQUID_IDX": ("Nifty Liquid Index", "Liquid & Arbitrage"),
    }
    for bid, rets in bench_rets.items():
        name, cat = bench_meta[bid]
        benchmarks[bid] = {
            "id": bid,
            "name": name,
            "category": cat,
            "navs": cum_nav(rets, 0, n - 1, base=100.0),
        }

    categories = [
        {
            "id": "Large Cap",
            "benchmarkId": "NIFTY50_TRI",
            "taxClass": "equity",
            "minHorizonYears": 5,
            "idealHorizonYears": "5–10+ yrs",
            "exitLoadPct": 1.0,
            "exitLoadMonths": 12,
            "sebiRule": "Min 80% in top 100 companies by full market cap.",
            "activeEdgeNote": "SPIVA India shows ~70–85% of active Large Cap funds trail Nifty 50/100 TRI over 5–10Y. Low-cost Direct Index is the hardest baseline to beat.",
        },
        {
            "id": "Flexi Cap",
            "benchmarkId": "NIFTY500_TRI",
            "taxClass": "equity",
            "minHorizonYears": 5,
            "idealHorizonYears": "5–10+ yrs",
            "exitLoadPct": 1.0,
            "exitLoadMonths": 12,
            "sebiRule": "Min 65% equity with unrestricted Large / Mid / Small allocation.",
            "activeEdgeNote": "Wide dispersion between disciplined downside-aware managers, closet indexers, and aggressive momentum funds.",
        },
        {
            "id": "Mid Cap",
            "benchmarkId": "NIFTY_MID150_TRI",
            "taxClass": "equity",
            "minHorizonYears": 7,
            "idealHorizonYears": "7–10+ yrs",
            "exitLoadPct": 1.0,
            "exitLoadMonths": 12,
            "sebiRule": "Min 65% in companies ranked 101–250 by market cap.",
            "activeEdgeNote": "Higher dispersion than Large Cap, but prone to 2–3 year cyclical drawdowns (e.g., 2018–2020).",
        },
        {
            "id": "Small Cap",
            "benchmarkId": "NIFTY_SMALL250_TRI",
            "taxClass": "equity",
            "minHorizonYears": 7,
            "idealHorizonYears": "7–15+ yrs (SIP preferred)",
            "exitLoadPct": 1.0,
            "exitLoadMonths": 12,
            "sebiRule": "Min 65% in companies ranked 251+ by market cap.",
            "activeEdgeNote": "Highest active alpha dispersion, but severe AUM capacity drag and 40–55% drawdown risk.",
        },
        {
            "id": "Hybrid / BAF",
            "benchmarkId": "CRISIL_HYBRID_65_35",
            "taxClass": "equity",
            "minHorizonYears": 3,
            "idealHorizonYears": "3–5 yrs",
            "exitLoadPct": 1.0,
            "exitLoadMonths": 12,
            "sebiRule": "Dynamic equity-debt (BAF) or 65–80% equity (Aggressive Hybrid), preserving equity taxation.",
            "activeEdgeNote": "Designed for 3–5Y horizons where pure equity crash risk is too high.",
        },
        {
            "id": "Short Duration Debt",
            "benchmarkId": "CRISIL_SHORT_DEBT",
            "taxClass": "debt",
            "minHorizonYears": 1,
            "idealHorizonYears": "1–3 yrs",
            "exitLoadPct": 0.0,
            "exitLoadMonths": 0,
            "sebiRule": "Macaulay Duration 1–3 years. Taxed at income slab rate post-Apr 2023.",
            "activeEdgeNote": "Never chase yield here — credit quality (AAA/Sovereign) and low TER dominate.",
        },
        {
            "id": "Liquid & Arbitrage",
            "benchmarkId": "NIFTY_LIQUID_IDX",
            "taxClass": "mixed",
            "minHorizonYears": 0.25,
            "idealHorizonYears": "< 1 yr (3m–12m)",
            "exitLoadPct": 0.0,
            "exitLoadMonths": 0,
            "sebiRule": "Liquid (<91d maturity, slab tax) vs Arbitrage (≥65% hedged equity, equity taxation).",
            "activeEdgeNote": "For 30% tax-slab investors with 3–12M horizons, Direct Arbitrage funds often beat Liquid funds post-tax.",
        },
    ]

    # Scheme archetypes per category — designed to authentically capture real empirical phenomena:
    # - Index funds beat most high-TER closet indexers
    # - Quality/low-downside funds persist better on risk-adjusted metrics
    # - High-beta / momentum-chasing funds look great at cycle peaks then mean-revert hard
    # - Bloated-AUM small-cap funds experience alpha decay in later years
    # - Dead/merged underperformers disappear mid-sample (for survivorship bias testing!)
    # - Credit-risk debt fund suffers a 2019-2020 IL&FS/Franklin style credit accident
    specs = [
        # --- LARGE CAP (9 schemes, 1 merged) ---
        dict(code="LC_IDX_01", name="Apex Nifty 50 Index Direct-Growth", amc="Apex AMC", cat="Large Cap", isIndex=True, ter=0.18, aumCr=24500, mgrYrs=8.5, style="Passive Index", start=0, end=None, beta=1.00, smid=0.0, qual=0.0, val=0.0, mom=0.0, alphaAnn=0.0, idio=0.0012),
        dict(code="LC_IDX_02", name="Nakshatra Nifty 50 Index Direct-Growth", amc="Nakshatra MF", cat="Large Cap", isIndex=True, ter=0.20, aumCr=18200, mgrYrs=7.0, style="Passive Index", start=0, end=None, beta=1.00, smid=0.0, qual=0.0, val=0.0, mom=0.0, alphaAnn=-0.0005, idio=0.0014),
        dict(code="LC_ACT_01", name="Indus Bluechip Quality Direct-Growth", amc="Indus MF", cat="Large Cap", isIndex=False, ter=0.68, aumCr=38400, mgrYrs=9.2, style="Quality GARP", start=0, end=None, beta=0.90, smid=0.08, qual=0.55, val=0.05, mom=0.05, alphaAnn=0.011, idio=0.0085),
        dict(code="LC_ACT_02", name="Deccan Top 100 Leaders Direct-Growth", amc="Deccan MF", cat="Large Cap", isIndex=False, ter=0.95, aumCr=31000, mgrYrs=5.4, style="Closet Index", start=0, end=None, beta=0.99, smid=0.04, qual=0.05, val=0.0, mom=0.05, alphaAnn=0.001, idio=0.0055),
        dict(code="LC_ACT_03", name="Surya Large Cap Value Direct-Growth", amc="Surya MF", cat="Large Cap", isIndex=False, ter=0.78, aumCr=19800, mgrYrs=6.8, style="Deep Value", start=0, end=None, beta=1.04, smid=0.10, qual=-0.10, val=0.70, mom=-0.10, alphaAnn=0.008, idio=0.0115),
        dict(code="LC_ACT_04", name="Vayu Large Cap Momentum Direct-Growth", amc="Vayu MF", cat="Large Cap", isIndex=False, ter=0.89, aumCr=14200, mgrYrs=3.2, style="High-Beta Growth", start=0, end=None, beta=1.12, smid=0.14, qual=-0.15, val=-0.20, mom=0.75, alphaAnn=0.004, idio=0.0135),
        dict(code="LC_ACT_05", name="Kaveri Core Equity Direct-Growth", amc="Kaveri MF", cat="Large Cap", isIndex=False, ter=1.08, aumCr=11500, mgrYrs=2.1, style="Closet Index", start=0, end=None, beta=1.01, smid=0.02, qual=-0.05, val=0.05, mom=0.0, alphaAnn=-0.004, idio=0.0068),
        dict(code="LC_ACT_06", name="Ganga Focus 30 Direct-Growth", amc="Ganga MF", cat="Large Cap", isIndex=False, ter=0.82, aumCr=9800, mgrYrs=4.5, style="Concentrated Growth", start=24, end=None, beta=1.06, smid=0.12, qual=0.10, val=-0.15, mom=0.35, alphaAnn=0.006, idio=0.0145),
        dict(code="LC_DEAD_01", name="Sahara Heritage Large Cap Direct-Growth [Merged 2021]", amc="Heritage MF", cat="Large Cap", isIndex=False, ter=1.24, aumCr=420, mgrYrs=0.0, style="Legacy Active", status="merged", endNote="Merged after persistent 5Y bottom-quartile drag", start=0, end=102, beta=1.05, smid=0.05, qual=-0.25, val=-0.10, mom=-0.15, alphaAnn=-0.026, idio=0.013),

        # --- FLEXI CAP (10 schemes, 2 dead/merged) ---
        dict(code="FC_IDX_01", name="Apex Nifty 500 Index Direct-Growth", amc="Apex AMC", cat="Flexi Cap", isIndex=True, ter=0.22, aumCr=14600, mgrYrs=6.5, style="Passive Broad Index", start=0, end=None, beta=1.00, smid=0.30, qual=0.0, val=0.0, mom=0.0, alphaAnn=0.0, idio=0.0014),
        dict(code="FC_ACT_01", name="Pragati Value & Global Flexi Cap Direct-Growth", amc="Pragati MF", cat="Flexi Cap", isIndex=False, ter=0.62, aumCr=74500, mgrYrs=11.4, style="Quality Value + Cash", start=0, end=None, beta=0.78, smid=0.18, qual=0.80, val=0.45, mom=0.0, alphaAnn=0.024, idio=0.0105, downProtect=0.76),
        dict(code="FC_ACT_02", name="Narmada Flexi Cap Consistency Direct-Growth", amc="Narmada MF", cat="Flexi Cap", isIndex=False, ter=0.74, aumCr=46200, mgrYrs=8.1, style="Core GARP", start=0, end=None, beta=0.92, smid=0.28, qual=0.50, val=0.25, mom=0.10, alphaAnn=0.016, idio=0.0095, downProtect=0.86),
        dict(code="FC_ACT_03", name="Vega Tactical Quant Flexi Direct-Growth", amc="Vega MF", cat="Flexi Cap", isIndex=False, ter=0.79, aumCr=16800, mgrYrs=4.8, style="Aggressive Momentum", start=0, end=None, beta=1.18, smid=0.55, qual=-0.25, val=0.10, mom=0.95, alphaAnn=0.018, idio=0.0185, downProtect=1.15),
        dict(code="FC_ACT_04", name="Surya Contra Flexi Direct-Growth", amc="Surya MF", cat="Flexi Cap", isIndex=False, ter=0.81, aumCr=34100, mgrYrs=7.6, style="Deep Value Contra", start=0, end=None, beta=0.98, smid=0.35, qual=0.05, val=0.85, mom=-0.15, alphaAnn=0.015, idio=0.0125),
        dict(code="FC_ACT_05", name="Deccan Multicap Hugger Direct-Growth", amc="Deccan MF", cat="Flexi Cap", isIndex=False, ter=1.05, aumCr=28900, mgrYrs=3.4, style="Closet Index", start=0, end=None, beta=1.00, smid=0.26, qual=0.0, val=0.0, mom=0.05, alphaAnn=-0.002, idio=0.0052),
        dict(code="FC_ACT_06", name="Indus Concentrated 25 Flexi Direct-Growth", amc="Indus MF", cat="Flexi Cap", isIndex=False, ter=0.85, aumCr=22400, mgrYrs=5.9, style="Concentrated Growth", start=0, end=None, beta=1.08, smid=0.32, qual=0.20, val=-0.30, mom=0.45, alphaAnn=0.009, idio=0.0155),
        dict(code="FC_ACT_07", name="Kaveri Dynamic Equity Flexi Direct-Growth", amc="Kaveri MF", cat="Flexi Cap", isIndex=False, ter=0.92, aumCr=12300, mgrYrs=2.8, style="Growth Rotation", start=12, end=None, beta=1.05, smid=0.40, qual=-0.10, val=-0.15, mom=0.40, alphaAnn=0.003, idio=0.0140),
        dict(code="FC_DEAD_01", name="Lotus Opportunistic Multi-Cap Direct [Merged 2020]", amc="Lotus MF", cat="Flexi Cap", isIndex=False, ter=1.32, aumCr=310, mgrYrs=0.0, style="High-Turnover Theme", status="merged", endNote="Merged after 2018-2020 governance & style drift drawdown", start=0, end=89, beta=1.16, smid=0.50, qual=-0.45, val=-0.15, mom=0.35, alphaAnn=-0.032, idio=0.017),
        dict(code="FC_DEAD_02", name="Orbit Star Pickers Flexi Direct [Merged 2023]", amc="Orbit MF", cat="Flexi Cap", isIndex=False, ter=1.18, aumCr=540, mgrYrs=0.0, style="Manager-Exit Drift", status="merged", endNote="Wound into sibling scheme after manager exit", start=0, end=124, beta=1.09, smid=0.35, qual=-0.20, val=-0.20, mom=0.25, alphaAnn=-0.019, idio=0.014),

        # --- MID CAP (9 schemes, 2 dead/merged) ---
        dict(code="MC_IDX_01", name="Apex Nifty Midcap 150 Index Direct-Growth", amc="Apex AMC", cat="Mid Cap", isIndex=True, ter=0.25, aumCr=11200, mgrYrs=5.8, style="Passive Index", start=0, end=None, beta=1.00, smid=0.95, qual=0.0, val=0.0, mom=0.0, alphaAnn=0.0, idio=0.0018),
        dict(code="MC_ACT_01", name="Narmada Midcap Quality Direct-Growth", amc="Narmada MF", cat="Mid Cap", isIndex=False, ter=0.72, aumCr=28500, mgrYrs=9.5, style="Quality Compounder", start=0, end=None, beta=0.86, smid=0.82, qual=0.75, val=0.15, mom=0.05, alphaAnn=0.022, idio=0.0110, downProtect=0.80),
        dict(code="MC_ACT_02", name="Indus Emerging Midcap Direct-Growth", amc="Indus MF", cat="Mid Cap", isIndex=False, ter=0.76, aumCr=44800, mgrYrs=7.2, style="GARP Scale", start=0, end=None, beta=0.96, smid=0.92, qual=0.40, val=0.20, mom=0.15, alphaAnn=0.018, idio=0.0115, aumDecayFrom=120, aumDecayRate=0.016),
        dict(code="MC_ACT_03", name="Vega Midcap High-Octane Direct-Growth", amc="Vega MF", cat="Mid Cap", isIndex=False, ter=0.84, aumCr=19400, mgrYrs=4.1, style="High-Beta Momentum", start=0, end=None, beta=1.15, smid=1.15, qual=-0.30, val=0.05, mom=0.90, alphaAnn=0.014, idio=0.0195, downProtect=1.18),
        dict(code="MC_ACT_04", name="Surya Midcap Value Direct-Growth", amc="Surya MF", cat="Mid Cap", isIndex=False, ter=0.80, aumCr=22100, mgrYrs=6.3, style="Deep Value", start=0, end=None, beta=0.98, smid=0.96, qual=0.05, val=0.75, mom=-0.10, alphaAnn=0.015, idio=0.0135),
        dict(code="MC_ACT_05", name="Deccan Midcap Opportunities Direct-Growth", amc="Deccan MF", cat="Mid Cap", isIndex=False, ter=0.98, aumCr=52000, mgrYrs=5.0, style="Large-AUM Core", start=0, end=None, beta=1.01, smid=0.88, qual=0.10, val=0.10, mom=0.10, alphaAnn=0.005, idio=0.0095, aumDecayFrom=108, aumDecayRate=0.014),
        dict(code="MC_ACT_06", name="Ganga Midcap Growth Direct-Growth", amc="Ganga MF", cat="Mid Cap", isIndex=False, ter=0.91, aumCr=15600, mgrYrs=3.7, style="Growth", start=18, end=None, beta=1.07, smid=1.02, qual=0.05, val=-0.25, mom=0.45, alphaAnn=0.006, idio=0.0150),
        dict(code="MC_DEAD_01", name="Zenith Midcap Alpha Direct [Merged 2020]", amc="Zenith MF", cat="Mid Cap", isIndex=False, ter=1.35, aumCr=280, mgrYrs=0.0, style="Leveraged Cyclical", status="merged", endNote="Merged after -48% drawdown in 2018-2020 midcap bear", start=0, end=88, beta=1.22, smid=1.20, qual=-0.50, val=0.10, mom=0.20, alphaAnn=-0.035, idio=0.021),
        dict(code="MC_DEAD_02", name="Crescent Midcap Select Direct [Merged 2022]", amc="Crescent MF", cat="Mid Cap", isIndex=False, ter=1.21, aumCr=610, mgrYrs=0.0, style="Over-Concentrated", status="merged", endNote="Merged following persistent 4Y benchmark lag", start=0, end=114, beta=1.08, smid=0.95, qual=-0.25, val=-0.15, mom=0.15, alphaAnn=-0.022, idio=0.016),

        # --- SMALL CAP (9 schemes, 2 dead/merged) ---
        dict(code="SC_IDX_01", name="Apex Nifty Smallcap 250 Index Direct-Growth", amc="Apex AMC", cat="Small Cap", isIndex=True, ter=0.30, aumCr=7400, mgrYrs=5.2, style="Passive Index", start=0, end=None, beta=1.00, smid=1.10, smallExtra=0.85, qual=0.0, val=0.0, mom=0.0, alphaAnn=0.0, idio=0.0020),
        dict(code="SC_ACT_01", name="Pragati Disciplined Small Cap Direct-Growth", amc="Pragati MF", cat="Small Cap", isIndex=False, ter=0.71, aumCr=14800, mgrYrs=8.9, style="Quality + Liquidity Capped", start=0, end=None, beta=0.84, smid=0.92, smallExtra=0.70, qual=0.80, val=0.25, mom=0.05, alphaAnn=0.029, idio=0.0130, downProtect=0.78),
        dict(code="SC_ACT_02", name="Indus Giant Small Cap Direct-Growth", amc="Indus MF", cat="Small Cap", isIndex=False, ter=0.78, aumCr=58400, mgrYrs=9.8, style="Bloated-AUM Veteran", start=0, end=None, beta=0.94, smid=1.00, smallExtra=0.78, qual=0.45, val=0.20, mom=0.10, alphaAnn=0.031, idio=0.0125, aumDecayFrom=118, aumDecayRate=0.032),
        dict(code="SC_ACT_03", name="Vega Small Cap Rocket Direct-Growth", amc="Vega MF", cat="Small Cap", isIndex=False, ter=0.82, aumCr=26900, mgrYrs=4.6, style="High-Beta Momentum", start=0, end=None, beta=1.18, smid=1.22, smallExtra=1.10, qual=-0.35, val=0.15, mom=0.95, alphaAnn=0.020, idio=0.0225, downProtect=1.22),
        dict(code="SC_ACT_04", name="Surya Small Cap Value Direct-Growth", amc="Surya MF", cat="Small Cap", isIndex=False, ter=0.76, aumCr=19200, mgrYrs=6.7, style="Deep Value", start=0, end=None, beta=0.96, smid=1.05, smallExtra=0.82, qual=0.10, val=0.80, mom=-0.10, alphaAnn=0.022, idio=0.0155),
        dict(code="SC_ACT_05", name="Narmada Small Cap Discovery Direct-Growth", amc="Narmada MF", cat="Small Cap", isIndex=False, ter=0.88, aumCr=36500, mgrYrs=5.5, style="Growth Scale", start=0, end=None, beta=1.04, smid=1.12, smallExtra=0.88, qual=0.15, val=-0.15, mom=0.35, alphaAnn=0.015, idio=0.0160, aumDecayFrom=126, aumDecayRate=0.020),
        dict(code="SC_ACT_06", name="Kaveri Micro & Small Direct-Growth", amc="Kaveri MF", cat="Small Cap", isIndex=False, ter=0.96, aumCr=8900, mgrYrs=3.1, style="Microcap Aggressive", start=24, end=None, beta=1.12, smid=1.18, smallExtra=1.08, qual=-0.20, val=0.05, mom=0.55, alphaAnn=0.011, idio=0.0210),
        dict(code="SC_DEAD_01", name="Horizon Small Cap Speculator Direct [Wound Up 2020]", amc="Horizon MF", cat="Small Cap", isIndex=False, ter=1.42, aumCr=190, mgrYrs=0.0, style="Illiquid Smallcap", status="wound_up", endNote="Wound up after severe 2018-2020 illiquidity crash", start=0, end=87, beta=1.25, smid=1.30, smallExtra=1.18, qual=-0.55, val=0.0, mom=0.30, alphaAnn=-0.044, idio=0.024),
        dict(code="SC_DEAD_02", name="Trident Emerging Stars Direct [Merged 2023]", amc="Trident MF", cat="Small Cap", isIndex=False, ter=1.28, aumCr=480, mgrYrs=0.0, style="High-Churn Theme", status="merged", endNote="Merged after liquidity stress & heavy redemptions", start=0, end=122, beta=1.14, smid=1.12, smallExtra=0.98, qual=-0.30, val=-0.15, mom=0.25, alphaAnn=-0.026, idio=0.019),

        # --- HYBRID / BAF (7 schemes) ---
        dict(code="HY_IDX_01", name="Apex 65/35 Hybrid Index Direct-Growth", amc="Apex AMC", cat="Hybrid / BAF", isIndex=True, ter=0.24, aumCr=8400, mgrYrs=5.5, style="Passive 65/35", start=0, end=None, hybridEq=0.65, smid=0.14, qual=0.0, val=0.0, mom=0.0, alphaAnn=0.0, idio=0.0014),
        dict(code="HY_ACT_01", name="Pragati Balanced Advantage Direct-Growth", amc="Pragati MF", cat="Hybrid / BAF", isIndex=False, ter=0.68, aumCr=68200, mgrYrs=9.4, style="Counter-Cyclical BAF", start=0, end=None, hybridEq=0.58, smid=0.10, qual=0.55, val=0.35, mom=-0.05, alphaAnn=0.015, idio=0.0068, downProtect=0.70),
        dict(code="HY_ACT_02", name="Indus Aggressive Hybrid Direct-Growth", amc="Indus MF", cat="Hybrid / BAF", isIndex=False, ter=0.76, aumCr=39500, mgrYrs=8.0, style="70/30 Quality Hybrid", start=0, end=None, hybridEq=0.70, smid=0.18, qual=0.45, val=0.15, mom=0.05, alphaAnn=0.012, idio=0.0078, downProtect=0.85),
        dict(code="HY_ACT_03", name="Narmada Dynamic Asset Allocator Direct-Growth", amc="Narmada MF", cat="Hybrid / BAF", isIndex=False, ter=0.82, aumCr=24700, mgrYrs=6.2, style="Pro-Cyclical BAF", start=0, end=None, hybridEq=0.62, smid=0.15, qual=0.15, val=0.05, mom=0.40, alphaAnn=0.007, idio=0.0092),
        dict(code="HY_ACT_04", name="Surya Multi-Asset Allocation Direct-Growth", amc="Surya MF", cat="Hybrid / BAF", isIndex=False, ter=0.65, aumCr=31800, mgrYrs=7.1, style="Equity+Debt+Gold", start=0, end=None, hybridEq=0.52, smid=0.12, qual=0.35, val=0.20, mom=0.10, alphaAnn=0.014, idio=0.0072, downProtect=0.68),
        dict(code="HY_ACT_05", name="Deccan Equity Savings Conservative Direct-Growth", amc="Deccan MF", cat="Hybrid / BAF", isIndex=False, ter=0.58, aumCr=12900, mgrYrs=6.6, style="30% Net Equity + Arb", start=0, end=None, hybridEq=0.32, smid=0.04, qual=0.25, val=0.10, mom=0.0, alphaAnn=0.004, idio=0.0042, downProtect=0.52),
        dict(code="HY_ACT_06", name="Kaveri Hybrid Opportunities Direct-Growth", amc="Kaveri MF", cat="Hybrid / BAF", isIndex=False, ter=1.12, aumCr=6400, mgrYrs=2.9, style="High-Fee Hybrid", start=0, end=None, hybridEq=0.74, smid=0.26, qual=-0.20, val=-0.10, mom=0.25, alphaAnn=-0.008, idio=0.0110),

        # --- SHORT DURATION DEBT (6 schemes, 1 credit-accident wound-up) ---
        dict(code="DB_IDX_01", name="Apex Target-Maturity SDL/PSU Index Direct-Growth", amc="Apex AMC", cat="Short Duration Debt", isIndex=True, ter=0.18, aumCr=11800, mgrYrs=6.0, style="Sovereign/AAA Passive", start=0, end=None, debtMode="aaa", creditRisk=0.0, alphaAnn=0.0005, idio=0.0014),
        dict(code="DB_ACT_01", name="Indus Corporate Bond AAA Direct-Growth", amc="Indus MF", cat="Short Duration Debt", isIndex=False, ter=0.32, aumCr=29400, mgrYrs=8.8, style="100% AAA/Sovereign", start=0, end=None, debtMode="aaa", creditRisk=0.0, alphaAnn=0.0025, idio=0.0018),
        dict(code="DB_ACT_02", name="Narmada Banking & PSU Debt Direct-Growth", amc="Narmada MF", cat="Short Duration Debt", isIndex=False, ter=0.35, aumCr=21600, mgrYrs=7.9, style="PSU/Bank AAA", start=0, end=None, debtMode="aaa", creditRisk=0.0, alphaAnn=0.0022, idio=0.0019),
        dict(code="DB_ACT_03", name="Surya Short Duration Quality Direct-Growth", amc="Surya MF", cat="Short Duration Debt", isIndex=False, ter=0.38, aumCr=16300, mgrYrs=7.4, style="AAA + Sovereign", start=0, end=None, debtMode="aaa", creditRisk=0.0, alphaAnn=0.0018, idio=0.0020),
        dict(code="DB_ACT_04", name="Deccan Yield Enhancer Short Debt Direct-Growth", amc="Deccan MF", cat="Short Duration Debt", isIndex=False, ter=0.68, aumCr=8200, mgrYrs=4.2, style="AA/A+ Yield Chaser", start=0, end=None, debtMode="credit_mild", creditRisk=0.45, alphaAnn=0.0095, idio=0.0032),
        dict(code="DB_DEAD_01", name="Vanguardia Credit Accrual Short Direct [Wound Up 2020]", amc="Vanguardia MF", cat="Short Duration Debt", isIndex=False, ter=0.92, aumCr=350, mgrYrs=0.0, style="Sub-AA Credit Risk", status="wound_up", endNote="Wound up Apr 2020 after credit default & liquidity freeze (classic yield-chasing trap)", start=0, end=87, debtMode="credit_blowup", creditRisk=1.0, alphaAnn=0.0165, idio=0.0038),

        # --- LIQUID & ARBITRAGE (6 schemes) ---
        dict(code="LQ_ACT_01", name="Indus Liquid Direct-Growth", amc="Indus MF", cat="Liquid & Arbitrage", isIndex=False, ter=0.19, aumCr=64200, mgrYrs=10.1, style="Sovereign/A1+ Liquid", taxOverride="debt", start=0, end=None, cashMode="liquid", alphaAnn=0.0012, idio=0.0003),
        dict(code="LQ_ACT_02", name="Pragati Liquid Treasury Direct-Growth", amc="Pragati MF", cat="Liquid & Arbitrage", isIndex=False, ter=0.16, aumCr=19800, mgrYrs=8.5, style="T-Bill Heavy Liquid", taxOverride="debt", start=0, end=None, cashMode="liquid", alphaAnn=0.0008, idio=0.0002),
        dict(code="LQ_ACT_03", name="Surya Overnight Direct-Growth", amc="Surya MF", cat="Liquid & Arbitrage", isIndex=False, ter=0.11, aumCr=22500, mgrYrs=7.3, style="TREPS Overnight", taxOverride="debt", start=0, end=None, cashMode="overnight", alphaAnn=-0.0025, idio=0.00015),
        dict(code="AR_ACT_01", name="Narmada Arbitrage Direct-Growth", amc="Narmada MF", cat="Liquid & Arbitrage", isIndex=False, ter=0.38, aumCr=41200, mgrYrs=9.0, style="Equity-Taxed Arbitrage", taxOverride="equity", start=0, end=None, cashMode="arb", alphaAnn=0.0030, idio=0.0008),
        dict(code="AR_ACT_02", name="Indus Arbitrage Direct-Growth", amc="Indus MF", cat="Liquid & Arbitrage", isIndex=False, ter=0.41, aumCr=35600, mgrYrs=8.2, style="Equity-Taxed Arbitrage", taxOverride="equity", start=0, end=None, cashMode="arb", alphaAnn=0.0026, idio=0.0009),
        dict(code="AR_ACT_03", name="Deccan Arbitrage Direct-Growth", amc="Deccan MF", cat="Liquid & Arbitrage", isIndex=False, ter=0.54, aumCr=18900, mgrYrs=5.4, style="Equity-Taxed Arbitrage", taxOverride="equity", start=0, end=None, cashMode="arb", alphaAnn=0.0012, idio=0.0010),
    ]

    funds = []
    for sp in specs:
        cat = sp["cat"]
        start_i = sp.get("start", 0)
        end_i = sp.get("end") if sp.get("end") is not None else n - 1
        ter_m = sp["ter"] / 100.0 / 12.0
        rets = [0.0] * n

        for i in range(start_i, end_i + 1):
            if "cashMode" in sp:
                cm = sp["cashMode"]
                base_r = f["liquid"][i] if cm in ("liquid", "overnight") else f["arb"][i]
                r = base_r + sp["alphaAnn"] / 12.0 - ter_m + rng.gauss(0.0, sp["idio"])
                r = max(-0.004, r)
            elif "debtMode" in sp:
                dm = sp["debtMode"]
                r = f["debt_short"][i] + sp["alphaAnn"] / 12.0 - ter_m + rng.gauss(0.0, sp["idio"])
                # Realistic IL&FS (Sep 2018) / DHFL (Jun 2019) / COVID credit freeze (Mar-Apr 2020)
                ym = int(dates[i][:4]) * 100 + int(dates[i][5:7])
                if dm == "credit_mild" and ym in (201809, 201906, 202003):
                    r -= 0.022
                if dm == "credit_blowup":
                    if ym == 201809:
                        r -= 0.035
                    elif ym == 201906:
                        r -= 0.048
                    elif ym == 202003:
                        r -= 0.095
                    elif ym == 202004:
                        r -= 0.140
            elif "hybridEq" in sp:
                eq_w = sp["hybridEq"]
                eq_r = (
                    f["large"][i]
                    + sp.get("smid", 0.1) * f["smid"][i]
                    + sp.get("qual", 0.0) * f["quality"][i]
                    + sp.get("val", 0.0) * f["value"][i]
                    + sp.get("mom", 0.0) * f["momentum"][i]
                )
                dp = sp.get("downProtect", 1.0)
                if eq_r < 0:
                    eq_r *= dp
                r = eq_w * eq_r + (1.0 - eq_w) * f["debt_short"][i] + sp["alphaAnn"] / 12.0 - ter_m + rng.gauss(0.0, sp["idio"])
            else:
                # Equity fund
                alpha_m = sp["alphaAnn"] / 12.0
                if "aumDecayFrom" in sp and i >= sp["aumDecayFrom"]:
                    alpha_m -= sp["aumDecayRate"] / 12.0
                raw_eq = (
                    sp["beta"] * f["large"][i]
                    + sp.get("smid", 0.0) * f["smid"][i]
                    + sp.get("smallExtra", 0.0) * f["small_extra"][i]
                    + sp.get("qual", 0.0) * f["quality"][i]
                    + sp.get("val", 0.0) * f["value"][i]
                    + sp.get("mom", 0.0) * f["momentum"][i]
                )
                dp = sp.get("downProtect", 1.0)
                if f["large"][i] < -0.015:
                    raw_eq *= dp
                r = raw_eq + alpha_m - ter_m + rng.gauss(0.0, sp["idio"])
            rets[i] = r

        base_nav = round(rng.uniform(12.0, 48.0), 2)
        navs = cum_nav(rets, start_i, end_i, base=base_nav)

        # Assign realistic liquidity/capacity flags for Small/Mid Cap
        liq_days = None
        if cat == "Small Cap":
            liq_days = int(max(4, min(68, round(sp["aumCr"] / 900.0 + rng.uniform(2, 8)))))
        elif cat == "Mid Cap":
            liq_days = int(max(3, min(38, round(sp["aumCr"] / 1600.0 + rng.uniform(1, 5)))))

        funds.append({
            "code": sp["code"],
            "name": sp["name"],
            "amc": sp["amc"],
            "category": cat,
            "plan": "Direct - Growth",
            "isIndex": sp["isIndex"],
            "status": sp.get("status", "active"),
            "statusNote": sp.get("endNote", ""),
            "launchDate": dates[start_i],
            "endDate": dates[end_i] if sp.get("status", "active") != "active" else None,
            "ter": sp["ter"],
            "aumCr": sp["aumCr"],
            "managerTenureYrs": sp["mgrYrs"],
            "style": sp["style"],
            "taxClass": sp.get("taxOverride", next(c["taxClass"] for c in categories if c["id"] == cat)),
            "stressTestDays50Pct": liq_days,
            "navs": navs,
        })

    payload = {
        "meta": {
            "version": "1.0",
            "mode": "calibrated_simulation",
            "modeLabel": "Illustrative Offline Sample (Placeholder Fund Names — Not Live AMFI)",
            "sourceNote": (
                "You are viewing offline illustrative placeholder schemes (e.g., Narmada, Indus, Pragati) "
                "calibrated to 2013–2026 Indian market cycles. Live AMFI Direct-Growth schemes replace this "
                "sample automatically once the daily AMFI sync runs."
            ),
            "generatedAt": str(date.today()),
            "frequency": "monthly",
            "startDate": dates[0],
            "endDate": dates[-1],
            "riskFreeRatePct": 6.5,
            "schemeCount": len(funds),
            "activeCount": sum(1 for x in funds if x["status"] == "active"),
            "deadCount": sum(1 for x in funds if x["status"] != "active"),
        },
        "dates": dates,
        "categories": categories,
        "benchmarks": benchmarks,
        "funds": funds,
    }

    os.makedirs(os.path.dirname(OUT_PATH), exist_ok=True)
    with open(OUT_PATH, "w", encoding="utf-8") as fp:
        json.dump(payload, fp, separators=(",", ":"))
    print(f"Wrote {OUT_PATH} ({os.path.getsize(OUT_PATH)/1024:.1f} KB, {len(funds)} schemes, {n} months)")


if __name__ == "__main__":
    build_dataset()
