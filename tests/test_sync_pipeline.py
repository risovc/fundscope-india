import json
import os
import sys
import unittest
from datetime import date, timedelta

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "scripts"))

import sync_amfi_to_r2 as sync  # noqa: E402


SAMPLE_TER_CSV_V2 = """"NSDL Scheme Code","Scheme Name","Regular Plan - Base Expense Ratio (BER) (%)","Regular Plan - Brokerage cost (%)","Regular Plan - Transaction Cost incurred for the purpose of execution of trade (%)","Regular Plan - Statutory Levies (including GST) (%)","Regular Plan - Total TER (%)","Direct Plan - Base Expense Ratio (BER) (%)","Direct Plan - Brokerage cost (%)","Direct Plan - Transaction Cost incurred for the purpose of execution of trade (%)","Direct Plan - Statutory Levies (including GST) (%)","Direct Plan - Total TER (%)"
"360O/O/E/FCF/23/02/0006","360 One Flexicap Fund",1.71,0.09,0.01,0.48,2.29,0.50,0.09,0.01,0.27,0.87
"KOTK/O/H/ARB/13/01/0001","Kotak Arbitrage Fund",0.98,0.25,0.08,1.62,2.93,0.34,0.25,0.08,1.62,2.29
"360O/O/O/GET/25/01/0008","360 One Gold ETF",0.40,0.0,0.0,0.07,0.47,0.0,0.0,0.0,0.0,0.0
"""

SAMPLE_NAVALL_8COL = """Scheme Code;ISIN Div Payout/ ISIN Growth;ISIN Div Reinvestment;Scheme Name;Plan;Option;Net Asset Value;Date
Open Ended Schemes(Debt Scheme - Liquid Fund)
Franklin Templeton Mutual Fund
118577;INF090I01JV2;-;Franklin India Liquid Fund - Super Institutional Plan;Direct;Growth;4340.8586;14-Dec-2026
118570;INF090I01AA1;-;Franklin India Liquid Fund - Institutional Plan;Direct;Growth;4100.0000;14-Dec-2026
118571;INF090I01BB2;-;Franklin India Liquid Fund - Super Institutional Plan;Regular;Growth;3900.0000;14-Dec-2026
118572;INF090I01CC3;-;Franklin India Liquid Fund - Super Institutional Plan;Direct;IDCW;1000.5000;14-Dec-2026
Open Ended Schemes(Other Scheme - Index Funds)
360 ONE Mutual Fund
151234;INF579M01999;-;360 ONE ELSS Tax Saver Nifty 50 Index Fund;Direct;Growth;14.20;14-Dec-2026
120716;INF789F01XA0;-;UTI Nifty 50 Index Fund;Direct;Growth;168.42;14-Dec-2026
"""


class TestSyncPipeline(unittest.TestCase):
    def test_sebi_2026_12col_ter_csv_parsing(self):
        idx = sync.parse_bulk_amfi_ter_csv(SAMPLE_TER_CSV_V2)
        fc = sync.match_ter_from_index(idx, "360 One Flexicap Fund - Direct Plan - Growth")
        self.assertIsNotNone(fc)
        self.assertEqual(fc["ter"], 0.87)
        self.assertEqual(fc["ber"], 0.50)
        self.assertEqual(fc["brokerage"], 0.09)
        self.assertEqual(fc["txCost"], 0.01)
        self.assertEqual(fc["levies"], 0.27)
        self.assertEqual(fc["regTer"], 2.29)
        self.assertEqual(fc["regBer"], 1.71)

        arb = sync.match_ter_from_index(idx, "Kotak Arbitrage Fund - Direct - Growth")
        self.assertIsNotNone(arb)
        self.assertEqual(arb["ber"], 0.34)
        self.assertEqual(arb["ter"], 2.29)
        self.assertEqual(arb["regTer"], 2.93)

        # 0.0% Direct ETF row should be ignored
        self.assertIsNone(sync.match_ter_from_index(idx, "360 One Gold ETF"))

    def test_super_institutional_preserved_and_institutional_excluded(self):
        parsed = sync.parse_navall_text(SAMPLE_NAVALL_8COL)
        self.assertIn("118577", parsed)
        self.assertEqual(parsed["118577"]["category"], "Liquid & Arbitrage")
        self.assertEqual(parsed["118577"]["taxClass"], "debt")
        self.assertEqual(parsed["118577"]["latestDate"], "2026-12-14")
        # Plain Institutional, Regular, IDCW, and ELSS must all be excluded
        self.assertNotIn("118570", parsed)
        self.assertNotIn("118571", parsed)
        self.assertNotIn("118572", parsed)
        self.assertNotIn("151234", parsed)
        # Normal Nifty 50 Index fund included as Large Cap index
        self.assertIn("120716", parsed)
        self.assertTrue(parsed["120716"]["isIndex"])
        self.assertEqual(parsed["120716"]["category"], "Large Cap")

    def test_daily_stats_full_and_incremental(self):
        # Build ~420 trading days with a sharp intra-month crash of -35% on day 120
        start = date(2025, 1, 2)
        rows = []
        d = start
        for i in range(420):
            if i < 100:
                nav = 100.0 + i * 0.2  # peak 119.8 -> 120.0
            elif i < 120:
                nav = 120.0 * (1.0 - 0.35 * ((i - 99) / 20.0))  # trough 78.0
            else:
                nav = 78.0 + (i - 119) * 0.18
            rows.append((d.strftime("%Y-%m-%d"), round(nav, 4)))
            d += timedelta(days=1)

        stats, recent = sync.compute_daily_stats(rows, "Flexi Cap")
        self.assertTrue(stats["fullDailyComputed"])
        self.assertAlmostEqual(stats["dailyMaxDDFull"], -0.35, places=2)
        self.assertEqual(len(recent), 275)
        self.assertIsNotNone(stats["dayChangePct"])
        self.assertIsNotNone(stats["ret1W"])
        self.assertIsNotNone(stats["ret1M"])
        self.assertIsNotNone(stats["retYTD"])

        # Incremental update 1 day later must preserve the historical -35% dailyMaxDDFull even though recent buffer is 275 days
        next_dt = d.strftime("%Y-%m-%d")
        next_nav = rows[-1][1] * 1.01
        inc_rows = [(dt, v) for dt, v in recent] + [(next_dt, next_nav)]
        stats2, _ = sync.compute_daily_stats(inc_rows, "Flexi Cap", prev_stats=stats)
        self.assertAlmostEqual(stats2["dailyMaxDDFull"], -0.35, places=2)
        self.assertAlmostEqual(stats2["dayChangePct"], 1.0, places=2)
        self.assertEqual(stats2["latestNavDate"], next_dt)

    def test_rolling_history_and_dedup(self):
        h = {}
        for m in range(1, 22):
            ym = f"{2025 + (m - 1) // 12:04d}-{((m - 1) % 12) + 1:02d}"
            h = sync.update_rolling_history(h, ym, 1000 + m * 10, max_items=18)
        self.assertEqual(len(h), 18)
        self.assertNotIn("2025-01", h)

        dups = [
            {"code": "1", "isin": "INF111111111", "name": "Test Liquid Fund", "category": "Liquid & Arbitrage", "status": "active", "aumCr": 5000, "navs": [10, 11]},
            {"code": "2", "isin": "", "name": "Test Liquid Fund", "category": "Liquid & Arbitrage", "status": "active", "aumCr": 0, "navs": [10]},
        ]
        kept = sync.deduplicate_funds(dups)
        self.assertEqual(len(kept), 1)
        self.assertEqual(kept[0]["code"], "1")

    def test_benchmark_proxy_from_tag(self):
        dates = sync.build_monthly_grid("2026-01", "2026-12")
        funds = [
            {"code": "IDX", "category": "Large Cap", "isIndex": True, "navs": [100 + i for i in range(12)]},
        ]
        template = {"benchmarks": {"NIFTY50_TRI": {"name": "Nifty 50 TRI"}}}
        cat = {"id": "Large Cap", "benchmarkId": "NIFTY50_TRI"}
        res = sync.build_benchmark_series("NIFTY50_TRI", cat, funds, dates, template)
        self.assertEqual(res["source"], "official_nse_tri")
        self.assertEqual(res["csvThrough"], "2026-11")
        self.assertEqual(res["proxyFrom"], "2026-12")

    def test_validate_universe_payload_gate(self):
        dates = sync.build_monthly_grid("2024-01", "2026-01")
        good_funds = [
            {"code": str(i), "name": f"Fund {i}", "category": "Flexi Cap", "status": "active", "navs": [100 + k for k in range(len(dates))]}
            for i in range(15)
        ]
        payload = {"dates": dates, "benchmarks": {"B": {"navs": [100 + k for k in range(len(dates))]}}, "funds": good_funds}
        self.assertEqual(sync.validate_universe_payload(payload, prev_active_count=15), [])
        # Drop >25% active count -> must fail
        errs = sync.validate_universe_payload(payload, prev_active_count=100)
        self.assertTrue(any("dropped sharply" in e for e in errs))
        # Liquid >20% jump -> must fail
        payload["funds"][0]["category"] = "Liquid & Arbitrage"
        payload["funds"][0]["navs"][-1] = payload["funds"][0]["navs"][-2] * 1.5
        errs2 = sync.validate_universe_payload(payload, prev_active_count=15)
        self.assertTrue(any("extreme monthly jump" in e for e in errs2))

    def test_expanded_sebi_2026_and_index_mapping(self):
        cases = [
            # Broad & flagship index funds (incl. Nifty Next 50, Sensex, legacy SBI Nifty Index, Taurus Nifty 50)
            ("Open Ended Schemes(Other Scheme - Index Funds)", "SBI Nifty Next 50 Index Fund", "Large Cap", "Nifty Next 50 Index", False),
            ("Open Ended Schemes(Other Scheme - Index Funds)", "SBI NIFTY INDEX FUND", "Large Cap", "Nifty 50 Index", True),
            ("Open Ended Schemes(Other Scheme - Index Funds)", "Taurus Nifty 50 Index Fund", "Large Cap", "Nifty 50 Index", True),
            ("Open Ended Schemes(Other Scheme - Index Funds)", "HDFC BSE Sensex Index Fund", "Large Cap", "BSE Sensex Index", False),
            ("Open Ended Schemes(Index Funds - Equity Funds)", "HDFC NIFTY50 Equal Weight Index Fund", "Large Cap", "Equal-Weight Index", False),
            ("Open Ended Schemes(Other Scheme - Index Funds)", "Motilal Oswal BSE 1000 Index Fund", "Flexi Cap", "Total Market Index", False),
            ("Open Ended Schemes(Other Scheme - Index Funds)", "Zerodha CASE Nifty LargeMidcap 250 Index Fund", "Flexi Cap", "LargeMidcap 250 Index", False),
            ("Open Ended Schemes(Other Scheme - Index Funds)", "UTI Nifty 200 Momentum 30 Index Fund", "Flexi Cap", "Factor / Smart-Beta Index", False),
            ("Open Ended Schemes(Other Scheme - Index Funds)", "HDFC BSE 500 Index Fund", "Flexi Cap", "BSE 500 Index", False),
            ("Open Ended Schemes(Index Funds - Equity Funds)", "Motilal Oswal Nifty 500 Index Fund", "Flexi Cap", "Nifty 500 Index", True),
            ("Open Ended Schemes(Index Funds - Equity Funds)", "Navi Nifty Midsmallcap 400 Index Fund", "Mid Cap", "MidSmallcap 400 Index", False),
            ("Open Ended Schemes(Other Scheme - Index Funds)", "Motilal Oswal Nifty Microcap 250 Index Fund", "Small Cap", "Microcap 250 Index", False),
            # Active equity categories mapped into Flexi Cap with normalized styles
            ("Open Ended Schemes(Equity Scheme - Large Cap Fund)", "Kotak Large Cap Fund", "Large Cap", "Large Cap Fund", False),
            ("Open Ended Schemes(Equity Schemes - Large & Mid Cap Fund)", "Mirae Asset Large & Midcap Fund", "Flexi Cap", "Large & Mid Cap", False),
            ("Open Ended Schemes(Equity Schemes - Multi Cap Fund)", "Nippon India Multi Cap Fund", "Flexi Cap", "Multi Cap", False),
            ("Open Ended Schemes(Equity Scheme - Value Fund)", "ICICI Prudential Value Discovery Fund", "Flexi Cap", "Value / Contra", False),
            ("Open Ended Schemes(Equity Schemes - Contra Fund)", "SBI Contra Fund", "Flexi Cap", "Value / Contra", False),
            ("Open Ended Schemes(Equity Schemes - Focused Fund)", "HDFC Focused Fund", "Flexi Cap", "Focused", False),
            # SEBI 2026 renamed short-term debt headers
            ("Open Ended Schemes(Income/Debt Oriented Schemes - Short Term Fund)", "HDFC Short Term Debt Fund", "Short Duration Debt", "Short Duration", False),
            ("Open Ended Schemes(Income/Debt Oriented Schemes - Ultra Short Term Fund)", "SBI Magnum Ultra Short Duration Fund", "Short Duration Debt", "Ultra Short / Low", False),
            ("Open Ended Schemes(Income/Debt Oriented Schemes - Ultra Short to Short Term Fund)", "ICICI Prudential Savings Fund", "Short Duration Debt", "Ultra Short / Low", False),
            ("Open Ended Schemes(Income/Debt Oriented Schemes - Money Market Fund)", "Aditya Birla Sun Life Money Manager Fund", "Short Duration Debt", "Money Market", False),
        ]
        for hdr, name, exp_cat, exp_style, exp_core in cases:
            cat = sync.map_sebi_header_to_category(hdr, name)
            self.assertEqual(cat, exp_cat, f"Failed cat for {hdr} | {name}")
            is_idx = "index" in hdr.lower()
            self.assertEqual(sync.normalize_scheme_style(hdr, name, cat, is_idx), exp_style, f"Failed style for {name}")
            self.assertEqual(sync.is_core_benchmark_index({"name": name, "isIndex": is_idx}, cat), exp_core, f"Failed core for {name}")

        excluded = [
            ("Open Ended Schemes(Other Scheme - Index Funds)", "360 ONE ELSS Tax Saver Nifty 50 Index Fund"),
            ("Open Ended Schemes(Other Scheme - Index Funds)", "ICICI Prudential Nifty G-Sec Dec 2030 Index Fund"),
            ("Open Ended Schemes(Index Funds - Debt Funds)", "HDFC Nifty SDL Oct 2026 Index Fund"),
            ("Open Ended Schemes(Other Scheme - Index Funds)", "Tata Nifty500 Multicap India Manufacturing 50:30:20 Index Fund"),
            ("Open Ended Schemes(Other Scheme - Index Funds)", "Tata Nifty500 Multicap Infrastructure 50:30:20 Index Fund"),
            ("Open Ended Schemes(Other Scheme - Index Funds)", "Motilal Oswal S&P 500 Index Fund"),
            ("Open Ended Schemes(Other Scheme - Index Funds)", "ICICI Prudential NASDAQ 100 Index Fund"),
            ("Open Ended Schemes(Equity Scheme - Sectoral/ Thematic)", "ICICI Prudential Technology Fund"),
            ("Open Ended Schemes(Other Scheme - FoF Domestic)", "Quantum Equity FoF"),
            ("Open Ended Schemes(Exchange Traded Funds (ETFs) - Equity ETF)", "UTI Nifty 50 ETF"),
            ("Open Ended Schemes(Income/Debt Oriented Schemes - Long Term Fund)", "HDFC Long Duration Debt Fund"),
            ("Open Ended Schemes(Income/Debt Oriented Schemes - Medium Term Fund)", "SBI Magnum Medium Duration Fund"),
        ]
        for hdr, name in excluded:
            self.assertIsNone(sync.map_sebi_header_to_category(hdr, name), f"Should exclude {hdr} | {name}")

    def test_benchmark_proxy_prefers_core_index_over_next50_and_factor(self):
        dates = sync.build_monthly_grid("2026-01", "2026-12")
        # Core Nifty 50 rises +1% in Dec; Next 50 & Equal Weight spike +15% and +20%
        core_navs = [100.0] * 11 + [101.0]
        next_navs = [100.0] * 11 + [115.0]
        ew_navs = [100.0] * 11 + [120.0]
        funds = [
            {"code": "CORE", "name": "UTI Nifty 50 Index Fund", "category": "Large Cap", "isIndex": True, "navs": core_navs},
            {"code": "NEXT", "name": "SBI Nifty Next 50 Index Fund", "category": "Large Cap", "isIndex": True, "navs": next_navs},
            {"code": "EW", "name": "DSP Nifty 50 Equal Weight Index Fund", "category": "Large Cap", "isIndex": True, "navs": ew_navs},
        ]
        template = {"benchmarks": {"NIFTY50_TRI": {"name": "Nifty 50 TRI"}}}
        cat = {"id": "Large Cap", "benchmarkId": "NIFTY50_TRI"}
        res = sync.build_benchmark_series("NIFTY50_TRI", cat, funds, dates, template)
        dec_ret = res["navs"][-1] / res["navs"][-2] - 1.0
        self.assertAlmostEqual(dec_ret, 0.01, places=4)

    def test_groww_map_payload_and_bundled_file(self):
        payload = sync.build_groww_map_payload({"150659": "lic-mf-multi-cap-fund-direct-growth"}, "2026-12-28")
        self.assertEqual(payload["count"], 1)
        self.assertEqual(payload["byCode"]["150659"], "lic-mf-multi-cap-fund-direct-growth")

        bundled = os.path.join(ROOT, "data", "groww-map.json")
        self.assertTrue(os.path.exists(bundled), "data/groww-map.json should be bundled")
        with open(bundled, "r", encoding="utf-8") as fh:
            doc = json.load(fh)
        by_code = doc.get("byCode") or {}
        self.assertGreaterEqual(len(by_code), 1000)
        self.assertEqual(by_code.get("150659"), "lic-mf-multi-cap-fund-direct-growth")
        self.assertEqual(by_code.get("152071"), "whiteoak-capital-multi-cap-fund-direct-growth")
        self.assertEqual(by_code.get("122639"), "parag-parikh-long-term-value-fund-direct-growth")
        self.assertEqual(by_code.get("150518"), "motilal-oswal-bse-enhanced-value-index-fund-direct-growth")

    def test_blank_plan_option_recovery_and_bse_enhanced_value(self):
        sample = """Scheme Code;ISIN Div Payout/ ISIN Growth;ISIN Div Reinvestment;Scheme Name;Plan;Option;Net Asset Value;Date
Open Ended Schemes(Other Scheme - Index Funds)
Motilal Oswal Mutual Fund
150518;INF247L01BF2;-;Motilal Oswal BSE Enhanced Value Index Fund;;;26.4247;30-Dec-2026
150519;INF247L01BG0;-;Motilal Oswal BSE Enhanced Value Index Fund;;;25.6618;30-Dec-2026
Open Ended Schemes(Equity Scheme - Mid Cap Fund)
Motilal Oswal Mutual Fund
127042;INF247L01445;-;Motilal Oswal Midcap Fund;;;105.1200;30-Dec-2026
127041;INF247L01437;-;Motilal Oswal Midcap Fund;;;92.4500;30-Dec-2026
127099;INF247L01499;-;Motilal Oswal Midcap Fund Regular Plan;;;90.0000;30-Dec-2026
"""
        # Without direct_growth_codes, blank Plan/Option rows are not admitted
        parsed_empty = sync.parse_navall_text(sample)
        self.assertEqual(parsed_empty, {})

        # With verified Direct-Growth codes (150518, 127042), ONLY Direct-Growth codes are recovered
        parsed = sync.parse_navall_text(sample, direct_growth_codes={"150518", "127042", "127099"})
        self.assertIn("150518", parsed)
        self.assertNotIn("150519", parsed)  # Regular Growth strictly excluded
        self.assertIn("127042", parsed)
        self.assertNotIn("127041", parsed)  # Regular Growth strictly excluded
        self.assertNotIn("127099", parsed)  # Explicit Regular name strictly excluded even if in set

        ev = parsed["150518"]
        self.assertEqual(ev["category"], "Flexi Cap")
        self.assertEqual(ev["style"], "Factor / Smart-Beta Index")
        self.assertTrue(ev["isIndex"])
        self.assertFalse(sync.is_core_benchmark_index(ev, "Flexi Cap"))
        self.assertEqual(parsed["127042"]["category"], "Mid Cap")


if __name__ == "__main__":
    unittest.main()
