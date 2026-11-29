# Official NSE Nifty TRI Benchmark CSVs (Optional Accuracy Upgrade)

Drop merged Total Returns Index (TRI) CSVs downloaded from `https://www.niftyindices.com/reports/historical-data` here using these exact filenames:

- `NIFTY50_TRI.csv` — Large Cap benchmark (Nifty 50 TRI)
- `NIFTY500_TRI.csv` — Flexi Cap benchmark (Nifty 500 TRI)
- `NIFTY_MID150_TRI.csv` — Mid Cap benchmark (Nifty Midcap 150 TRI)
- `NIFTY_SMALL250_TRI.csv` — Small Cap benchmark (Nifty Smallcap 250 TRI)

Because Nifty Indices caps each CSV download to 1 year, merge yearly chunks with:

```bash
python3 scripts/merge_tri_csvs.py ~/Downloads/nifty50_chunks/ data/benchmarks/NIFTY50_TRI.csv
```

When present, `scripts/sync_amfi_to_r2.py` automatically loads official NSE TRI monthly returns and seamlessly extends any trailing months via live Direct Index fund returns so nightly updates never go stale.
