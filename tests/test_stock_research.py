#!/usr/bin/env python3
"""Unit tests for the FundScope Stocks 7-workflow pipeline and bundled Titan seed."""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
sys.path.insert(0, str(ROOT / "scripts" / "stock_research"))

import compute_ratios  # noqa: E402
import fetch_data  # noqa: E402
import gemini_client  # noqa: E402
import run_pipeline  # noqa: E402


class MockR2:
    def __init__(self) -> None:
        self.store: dict[str, dict] = {}

    def get_json(self, key: str):
        return self.store.get(key)

    def put_json(self, key: str, obj):
        self.store[key] = json.loads(json.dumps(obj))


class TestStockResearchPipeline(unittest.TestCase):
    def test_extract_json_strips_fences_and_commentary(self):
        raw = 'Here is the result:\n```json\n{"schema_version": "1.0", "score": 7.5}\n```\nDone.'
        parsed = gemini_client.extract_json_object(raw)
        self.assertEqual(parsed["schema_version"], "1.0")
        self.assertEqual(parsed["score"], 7.5)

    def test_seed_titan_bundle_integrity_and_math(self):
        bundle_path = ROOT / "data" / "stocks" / "titan-nse" / "bundle.json"
        index_path = ROOT / "data" / "stocks" / "index.json"
        self.assertTrue(bundle_path.exists())
        self.assertTrue(index_path.exists())

        bundle = json.loads(bundle_path.read_text(encoding="utf-8"))
        for k in ("valuation_history", "wf1", "wf2", "wf3", "wf4", "wf4b", "wf5", "wf6"):
            self.assertIn(k, bundle)
        vh = bundle["valuation_history"]
        self.assertTrue(vh["available"])
        self.assertGreaterEqual(len(vh["chart_series"]), 20)
        self.assertIsNotNone(vh["multiple_bands"]["pe"]["median_5y"])

        # Verify balance sheet balances and deterministic WF6 score + target price match
        with tempfile.TemporaryDirectory() as tmp:
            tdir = Path(tmp)
            (tdir / "01-identify.json").write_text(json.dumps(bundle["wf1"]), encoding="utf-8")
            (tdir / "04-financials.json").write_text(json.dumps(bundle["wf4"]), encoding="utf-8")
            (tdir / "05-forensic.json").write_text(json.dumps(bundle["wf5"]), encoding="utf-8")
            (tdir / "06-investment-grade.json").write_text(json.dumps(bundle["wf6"]), encoding="utf-8")

            self.assertEqual(compute_ratios.compute_financial_metrics(tdir), 0)
            m = json.loads((tdir / "04b-computed-metrics.json").read_text(encoding="utf-8"))
            for check in m["balance_sheet_identity_checks"].values():
                self.assertTrue(check["balanced"])

            self.assertEqual(compute_ratios.compute_wf6_score(tdir), 0)
            g = json.loads((tdir / "06-investment-grade.json").read_text(encoding="utf-8"))
            self.assertEqual(g["final_score"], 6.7)
            self.assertEqual(g["action_band"], "Accumulate (6-7)")
            tp = g["target_price_0_3y"]
            self.assertGreater(tp["base_target"], tp["scenarios"]["bear"]["target_price"])
            self.assertLess(tp["base_target"], tp["scenarios"]["bull"]["target_price"])
            self.assertGreaterEqual(tp["base_upside_pct"], 15.0)
            self.assertLessEqual(tp["base_upside_pct"], 55.0)

            # Verify Hard Forensic Veto enforces <= 4.0 score cap AND <= 0% Base Target cap
            wf5_veto = dict(bundle["wf5"], hard_veto_triggered=True, hard_veto_reason="Unit test veto")
            (tdir / "05-forensic.json").write_text(json.dumps(wf5_veto), encoding="utf-8")
            self.assertEqual(compute_ratios.compute_wf6_score(tdir), 0)
            g_veto = json.loads((tdir / "06-investment-grade.json").read_text(encoding="utf-8"))
            self.assertLessEqual(g_veto["final_score"], 4.0)
            self.assertTrue(any("Hard Forensic Veto" in c for c in g_veto["caps_applied"]))
            self.assertLessEqual(g_veto["target_price_0_3y"]["base_upside_pct"], 0.0)
            self.assertTrue(len(g_veto["target_price_0_3y"]["guardrail_notes"]) >= 1)

    def test_target_price_modes_and_grade_guardrails(self):
        ident = {"price_at_research": {"value": 100.0, "currency": "USD"}}

        # 1. Watch band (5.0) caps aggressive +80% raw upside down to +15%
        grade_watch = {
            "price_at_research": {"value": 100.0, "currency": "USD"},
            "target_price_0_3y": {
                "method": "Forward Normalized EPS × Exit P/E (Corporate)",
                "metric_name": "Normalized EPS",
                "multiple_name": "P/E",
                "starting_metric_normalized": 5.0,
                "scenarios": {
                    "bear": {"growth_cagr_3y_pct": 5.0, "exit_multiple": 15.0},
                    "base": {"growth_cagr_3y_pct": 25.0, "exit_multiple": 20.0},
                    "bull": {"growth_cagr_3y_pct": 30.0, "exit_multiple": 24.0},
                },
            },
        }
        tp_watch = compute_ratios.compute_target_price_0_3y(grade_watch, ident, 5.0, "Watch (4-5)", "High", False)
        self.assertIsNotNone(tp_watch)
        self.assertLessEqual(tp_watch["base_upside_pct"], 15.0)
        self.assertGreaterEqual(tp_watch["base_upside_pct"], -10.0)
        self.assertTrue(tp_watch["guardrail_notes"])

        # 2. Avoid band (3.2) forces Base Target <= -5% and keeps Bear < Base < Bull
        tp_avoid = compute_ratios.compute_target_price_0_3y(grade_watch, ident, 3.2, "Avoid (1-3)", "High", False)
        self.assertLessEqual(tp_avoid["base_upside_pct"], -5.0)
        self.assertLess(tp_avoid["scenarios"]["bear"]["target_price"], tp_avoid["base_target"])
        self.assertGreater(tp_avoid["scenarios"]["bull"]["target_price"], tp_avoid["base_target"])

        # 3. Partial confidence caps High Conviction / Accumulate Base Target at <= +45%
        tp_partial = compute_ratios.compute_target_price_0_3y(grade_watch, ident, 7.4, "Accumulate (6-7)", "Partial", False)
        self.assertLessEqual(tp_partial["base_upside_pct"], 45.0)
        self.assertTrue(any("Data Confidence" in n for n in tp_partial["guardrail_notes"]))

        # 4. Bank/NBFC P/B mode
        grade_bank = {
            "price_at_research": {"value": 1500.0, "currency": "INR"},
            "target_price_0_3y": {
                "method": "Forward BVPS × Exit P/B (Bank/NBFC)",
                "metric_name": "BVPS",
                "multiple_name": "P/B",
                "starting_metric_normalized": 600.0,
                "scenarios": {
                    "bear": {"growth_cagr_3y_pct": 10.0, "exit_multiple": 1.8},
                    "base": {"growth_cagr_3y_pct": 14.0, "exit_multiple": 2.3},
                    "bull": {"growth_cagr_3y_pct": 17.0, "exit_multiple": 2.7},
                },
            },
        }
        tp_bank = compute_ratios.compute_target_price_0_3y(grade_bank, ident, 7.2, "Accumulate (6-7)", "High", False)
        self.assertAlmostEqual(tp_bank["scenarios"]["base"]["projected_metric_y3"], round(600.0 * (1.14 ** 3), 2), places=2)
        self.assertGreater(tp_bank["base_target"], 1500.0)

        # 5. REIT Exit Distribution Yield mode (NDCF / Yield %)
        grade_reit = {
            "price_at_research": {"value": 350.0, "currency": "INR"},
            "target_price_0_3y": {
                "method": "Forward NDCF/Unit ÷ Exit Distribution Yield (REIT)",
                "metric_name": "NDCF/Unit",
                "multiple_name": "Exit Yield %",
                "starting_metric_normalized": 24.0,
                "scenarios": {
                    "bear": {"growth_cagr_3y_pct": 3.0, "exit_multiple": 8.0},
                    "base": {"growth_cagr_3y_pct": 6.0, "exit_multiple": 6.8},
                    "bull": {"growth_cagr_3y_pct": 9.0, "exit_multiple": 6.0},
                },
            },
        }
        tp_reit = compute_ratios.compute_target_price_0_3y(grade_reit, ident, 6.8, "Accumulate (6-7)", "High", False)
        expected_y3 = round(24.0 * (1.06 ** 3), 2)
        self.assertAlmostEqual(tp_reit["scenarios"]["base"]["projected_metric_y3"], expected_y3, places=2)
        self.assertAlmostEqual(tp_reit["raw_base_target"], round(expected_y3 / 0.068, 1), places=1)

    def test_historical_multiple_band_and_risk_metrics(self):
        vals = [10.0, 12.0, 14.0, 16.0, 18.0, 20.0, 22.0, 24.0, 26.0, 28.0, 30.0]
        band = fetch_data._summarize_multiple_band(vals, current=15.0)
        self.assertIsNotNone(band)
        self.assertEqual(band["median_5y"], 20.0)
        self.assertEqual(band["p25"], 15.0)
        self.assertEqual(band["p75"], 25.0)
        self.assertGreater(band["current_percentile"], 20.0)
        self.assertLess(band["current_percentile"], 40.0)

        # Price series with clear 50% peak-to-trough drawdown (200 -> 100 -> 150)
        series = [
            ("2022-01-07", 100.0),
            ("2023-01-06", 200.0),
            ("2024-01-05", 100.0),
            ("2025-01-03", 125.0),
            ("2026-01-02", 140.0),
            ("2026-12-25", 150.0),
        ]
        pm = fetch_data._compute_price_risk_metrics(series, dma200_val=130.0)
        self.assertEqual(pm["max_drawdown_5y_pct"], -50.0)
        self.assertEqual(pm["current_price"], 150.0)
        self.assertAlmostEqual(pm["pct_vs_dma_200"], round(((150.0 - 130.0) / 130.0) * 100.0, 2), places=2)

    def test_stocks_ui_hides_internal_infra_labels(self):
        html_text = (ROOT / "stocks" / "index.html").read_text(encoding="utf-8").upper()
        js_text = (ROOT / "stocks" / "stocks.js").read_text(encoding="utf-8").upper()
        for forbidden in ("CLOUDFLARE R2", "GITHUB ACTIONS"):
            self.assertNotIn(forbidden, html_text)
            self.assertNotIn(forbidden, js_text)

    def test_upsert_r2_index_merges_and_sorts(self):
        r2 = MockR2()
        titan = json.loads((ROOT / "data" / "stocks" / "titan-nse" / "bundle.json").read_text(encoding="utf-8"))
        run_pipeline.upsert_r2_index(r2, titan)
        idx = r2.get_json("stocks/index.json")
        self.assertEqual(idx["count"], 1)
        self.assertEqual(idx["reports"][0]["slug"], "titan-nse")
        self.assertTrue(idx["reports"][0]["target_price_display"].startswith("INR "))
        self.assertIsNotNone(idx["reports"][0]["target_upside_pct"])

        # Upsert a higher-scoring second company and confirm sort order
        second = json.loads(json.dumps(titan))
        second["slug"] = "sample-high-nse"
        second["wf1"]["company_name"] = "Sample High Ltd"
        second["wf6"]["final_score"] = 8.4
        second["wf6"]["action_band"] = "High Conviction (8-10)"
        run_pipeline.upsert_r2_index(r2, second)
        idx2 = r2.get_json("stocks/index.json")
        self.assertEqual(idx2["count"], 2)
        self.assertEqual(idx2["reports"][0]["slug"], "sample-high-nse")

    def test_scale_sec_to_millions_and_prefetched_detection(self):
        raw_sec = {
            "source": "sec_edgar",
            "tier": 1,
            "entity_name": "Alphabet Inc.",
            "cik": "0001652044",
            "url": "https://www.sec.gov/edgar/browse/?CIK=0001652044",
            "statements": {
                "balance_sheet": {
                    "total_assets": {"unit": "USD", "values": {"FY2025": 595281000000.0}, "latest_interim": {"end_date": "2026-09-30", "value": 1003312000000.0}},
                    "total_liabilities": {"unit": "USD", "values": {"FY2025": 180016000000.0}, "latest_interim": None},
                    "total_equity": {"unit": "USD", "values": {"FY2025": 415265000000.0}, "latest_interim": None},
                    "empty_field": {"unit": None, "values": {}, "latest_interim": None},
                },
                "income_statement": {
                    "revenue": {"unit": "USD", "values": {"FY2025": 350018000000.0}},
                    "net_income": {"unit": "USD", "values": {"FY2025": 100118000000.0}},
                    "diluted_eps": {"unit": "USD/shares", "values": {"FY2025": 8.04}},
                },
                "cash_flow": {
                    "operating_cash_flow": {"unit": "USD", "values": {"FY2025": 125299000000.0}},
                    "capex": {"unit": "USD", "values": {"FY2025": 52535000000.0}},
                    "investing_cash_flow": {"unit": "USD", "values": {"FY2025": -45536000000.0}},
                },
            },
        }
        scaled = run_pipeline.scale_sec_to_millions(raw_sec)
        self.assertEqual(scaled["unit_scale"], "USD Millions")
        self.assertEqual(scaled["statements"]["balance_sheet"]["total_assets"]["values"]["FY2025"], 595281.0)
        self.assertEqual(scaled["statements"]["balance_sheet"]["total_assets"]["latest_interim"]["value"], 1003312.0)
        self.assertEqual(scaled["statements"]["income_statement"]["diluted_eps"]["values"]["FY2025"], 8.04)
        self.assertNotIn("empty_field", scaled["statements"]["balance_sheet"])
        self.assertTrue(run_pipeline.has_prefetched_statements(scaled))
        self.assertFalse(run_pipeline.has_prefetched_statements({}))

    def test_job_tracker_marks_active_step_failed(self):
        r2 = MockR2()
        tracker = run_pipeline.JobTracker(r2, "job-1", "googl-us", "Alphabet Inc.")
        tracker.update("04", "running", "Running WF4")
        tracker.update(message="Pipeline failed.", status="failed", error="TimeoutError")
        saved = r2.get_json("stocks/jobs/job-1.json")
        self.assertEqual(saved["status"], "failed")
        self.assertEqual(saved["steps"]["04"], "failed")


if __name__ == "__main__":
    unittest.main()
