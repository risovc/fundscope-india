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
        for k in ("wf1", "wf2", "wf3", "wf4", "wf4b", "wf5", "wf6"):
            self.assertIn(k, bundle)

        # Verify balance sheet balances and deterministic WF6 score matches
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

            # Verify Hard Forensic Veto enforces <= 4.0 cap
            wf5_veto = dict(bundle["wf5"], hard_veto_triggered=True, hard_veto_reason="Unit test veto")
            (tdir / "05-forensic.json").write_text(json.dumps(wf5_veto), encoding="utf-8")
            self.assertEqual(compute_ratios.compute_wf6_score(tdir), 0)
            g_veto = json.loads((tdir / "06-investment-grade.json").read_text(encoding="utf-8"))
            self.assertLessEqual(g_veto["final_score"], 4.0)
            self.assertTrue(any("Hard Forensic Veto" in c for c in g_veto["caps_applied"]))

    def test_upsert_r2_index_merges_and_sorts(self):
        r2 = MockR2()
        titan = json.loads((ROOT / "data" / "stocks" / "titan-nse" / "bundle.json").read_text(encoding="utf-8"))
        run_pipeline.upsert_r2_index(r2, titan)
        idx = r2.get_json("stocks/index.json")
        self.assertEqual(idx["count"], 1)
        self.assertEqual(idx["reports"][0]["slug"], "titan-nse")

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
