# FundScope India — Plain-English Mutual Fund Guide & Walk-Forward Backtesting Lab

An open, **zero-database** static web application for researching Indian Mutual Funds on **Cloudflare Pages + Cloudflare R2** (or anywhere static sites are hosted).

## Modules
1. **Find My Funds (Plain-English Start Here):** Answer 4 simple questions (time horizon, SIP/Lump Sum amount, crash comfort, tax bracket) → get a clear category allocation bar, realistic post-tax historical ₹ range (Unlucky / Typical / Strong), top shortlisted funds (Low-Cost Index Anchor + Resilient Active options) with **plain-English reasons & honest watch-outs**, and excluded categories explained.
2. **Compare & Screen (Custom Rule Studio):** Compare every fund by Rolling 3Y Beat Rate, Downside Capture, Sortino (Rf 6.5%), Closet-Indexer ($R^2$), and AUM capacity, with plain-English tooltips and custom signal weights.
3. **Test Strategies (Walk-Forward Lab):** Strict zero-lookahead out-of-sample testing across every quarterly start date (SIP & Lump Sum, Hold vs Annual Rebalance, post-Budget 2024 Indian STCG/LTCG + Exit Load, Survivorship Bias toggle, and Spearman Rank IC Predictive Power Chart).
4. **Check a Past Fund (Forensic Backtracker):** Audit any past pick from its exact entry date vs. Direct TRI Index + year-by-year peer quartile persistence + counterfactual review trigger.
5. **Import & Live AMFI Lookup:** Search any of India's 10,000+ AMFI schemes via `/api/mf`, or import `mfapi.in` JSON / CSV files 100% offline.

---

## Deploying on Cloudflare Pages + R2

1. Push the contents of this folder to a GitHub repository, with `index.html` at the top level. A private repository is recommended: GitHub pauses scheduled workflows in public repositories after 60 days without commits.
2. Cloudflare dashboard: Workers & Pages, Create, Pages, Connect to Git. Framework preset `None`, build command empty, build output directory `/`.
3. The R2 binding (`MF_DATA` to bucket `fundscope-data`) is declared in `wrangler.toml`. Confirm it is listed under the project's Settings, Bindings.
4. Create an R2 API token (Object Read & Write, limited to `fundscope-data`) and add four repository secrets under Settings, Secrets and variables, Actions: `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME`.
5. GitHub, Actions, "Nightly AMFI NAV Sync to Cloudflare R2", Run workflow. `curated` takes up to 10 Direct-Growth funds per category; `all` takes every open-ended Direct-Growth scheme in the seven categories.
6. Open `/api/universe` on the site. JSON containing `"mode":"live_amfi"` means the site is reading the bucket.

Everything in this repository is served publicly by Pages. Never commit keys.

Known limits of the live data: benchmarks are stand-ins built from category index funds or the category average, not official index series; funds whose fee lookup fails are shown as "Fee not verified" and fees are left out of their ranking; closed or merged funds are only retained from the first sync onward.

---

## Run & Verify Locally
```bash
node server.js
# Open http://127.0.0.1:8088/

node tests/verify_engine.js
```
