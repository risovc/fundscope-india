# FundScope India v3.0 — Mutual Fund Research, Quant Screener & Walk-Forward Lab

An open, **zero-database, zero-dependency** (vanilla JS/HTML/CSS + Python 3 stdlib) web application for researching Indian Mutual Funds on **Cloudflare Pages + Cloudflare R2** (or any static host).

## Modules
1. **Find My Funds (Plain-English Goal Guide):** Answer 4 inputs (horizon, SIP/Lump Sum or reverse target corpus, crash comfort, tax bracket) → category allocation blueprint, optional annual SIP step-up, post-tax historical ₹ outcome range (P10 / Median / P90), shortlisted Direct Index + resilient active funds, and excluded category guardrails.
2. **Compare & Screen (Quant Studio):**
   - Screen within one SEBI category or across **All Categories** (each scheme measured against its own TRI benchmark).
   - **5 Curated Column Views** (`Core`, `Risk & Ratios`, `Alpha & Capture`, `Drawdown & Tail`, `Returns & Rolling`) surfacing 25+ ratios: Sharpe, Sortino (91-day RBI T-Bill), Calmar, Martin (UPI), Pain Index, Omega, Treynor, Modigliani M² Alpha, Jensen Alpha, Information Ratio, Tracking Error, Beta, R², Upside/Downside Capture, Capture Ratio, Batting Average, VaR/CVaR 95%, Tail Ratio, Current Drawdown, Ulcer Index, Recovery Months, Rolling 3Y/5Y medians, IQR, `% ≥ 12%`, and Momentum 12-1.
   - **One-Click Smart Screen Recipes** (`All-Weather Compounders`, `Sleep-Well Defensive`, `Alpha Hunters`, `True Index Anchors`, `On Sale (Dip)`, `Closet Indexers`, `★ Watchlist`) plus persistent **Saved Screens**, 9 customizable factor sliders (6 presets), and 12 hard filter cutoffs.
   - **6 Interactive Scatter Axis Presets** (click any dot to open the fund dossier), **Copy Markdown**, and formula-safe **CSV Export** (50+ columns).
   - Keyboard navigation: `j`/`k` move rows, `Enter` open dossier, `s` star, `c` compare.
3. **4-Tab Fund Dossier Drawer:** `Overview` (latest daily NAV stats when synced, SEBI 2026 4-part fee stacked bar, Regular-vs-Direct 10Y SIP savings, AUM/BER/manager deltas, growth chart, official factsheet bridge), `All Ratios` (with in-category 0–100th peer-percentile bars), `Rolling & SIP` (1Y/3Y/5Y Lump-Sum CAGR & Rolling SIP XIRR + full percentile distribution), and `Drawdown & Notes` (interactive underwater chart, Indian crash episodes, and local-only research notes/tags).
4. **Test Strategies (5-Module Empirical Lab):**
   - `01 · Walk-Forward Rules`: Zero-lookahead quarterly cohort backtests with Indian FIFO taxes (incl. Sec 70/74 loss offsets, Sec 50AA debt treatment, Sec 112A grandfathering, per-scheme exit loads), cost-adjusted investable index baselines, and a **15-signal Spearman Rank IC** chart.
   - `02 · Portfolio Stress Test`: Multi-fund basket with annual tax-realized rebalancing, blended risk ratios, Indian crash scorecard, and saved portfolios.
   - `03 · LTCG Tax Harvester (₹1.25L/FY)`: Constant CAGR or real Nifty 500 TRI simulation with stamp duty & T+2 slippage.
   - `04 · Portfolio X-Ray`: Client-side 0–100 Health Score for up to 8 holdings (load from Blueprint/Compare/Watchlist/Stress or paste CSV), weighted BER/TER, Regular-vs-Direct annual savings, diversification ratio, effective independent bets, category/AMC/tax bars, correlation matrix, and diagnostic checklist.
   - `05 · Regular vs Direct & SWP`: Exact AMFI Regular-vs-Direct commission drag calculator + inflation-adjusted SWP sustainability simulator (constant CAGR or historical cohorts, with FIFO tax).
5. **Check a Past Fund (Forensic Backtracker):** Quarterly entry dates, strictly pre-entry snapshot, Hold vs. Investable Direct Index vs. counterfactual exit trigger, ratio strip, 1Y/3Y/5Y rolling chart, underwater drawdown chart, and calendar-year peer quartile drift.
6. **Productivity & Offline Import:** Command Palette (`⌘K` or `/`) with fund search & quick actions, side-by-side 2–4 fund comparison modal (best-value highlight, `Key / All` ratios, `Growth / Drawdown` toggle, `Copy MD`, return overlap matrix), shortcuts modal (`?`), live AMFI search (`/api/mf`), and offline JSON/CSV import (≤ 2 MB).

---

## Deploying on Cloudflare Pages + R2

1. Push this repository to GitHub with `index.html` at the top level. **Note:** GitHub automatically pauses scheduled workflows in public repositories after 60 days without commits (the sync workflow keeps least-privilege `contents: read`). Re-enable it manually or push/commit periodically if hosting publicly, or use a private repo.
2. In Cloudflare Workers & Pages, connect the repo with framework preset `None`, empty build command, and output directory `/`.
3. Confirm the R2 binding `MF_DATA` (declared in `wrangler.toml`) points to your bucket.
4. Add four GitHub Actions secrets: `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME`.
5. Run the **Nightly AMFI NAV Sync to Cloudflare R2** workflow manually (`mode=all` recommended once after upgrading to v3.0 to backfill 12-column SEBI 2026 Regular/Direct TER fields and compact daily NAV stats). Scheduled runs execute Mon–Sat at `18:23 UTC` (11:53 PM IST) with a concurrency lock, automated Saturday full refresh, pre-upload QA gate, and GitHub Step Summary.

---

## Run & Verify Locally
```bash
node server.js
# Open http://127.0.0.1:8088/

node tests/verify_engine.js
python3 -m unittest discover -s tests -p 'test_*.py' -v
```
