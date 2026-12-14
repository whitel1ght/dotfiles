# ECFX-20203 operator plan capture

Read-only GitLab note 4477016737; candidate c1d3e0e0, MR base 98588444e389e35d7d8de31dfe7a3352f3046672. No plan has been captured by this package. The three included SQL files are internal fragments, **not entrypoints**.

## Prerequisites and operation

Use `psql -X` with an approved read-only role/connection, independently verify that connection targets the intended environment, and run in an approved window. Do not put credentials in command lines or logs. Never point `staging01.sql` at prod: the confirmation is an operator assertion, not server identity verification. prod01 executes estimates only. staging01 actually executes each statement and requires both explicit confirmation and a catalog check that both valid/ready V1100 indexes have been prebuilt and swapped to their canonical names on `private.court_envelope`. This package does not build, swap, vacuum, or analyze indexes. Prebuild must be performed separately under its own approved procedure. Guard failure stops psql; a stricter equivalent index definition may be rejected.

Supply verified largest and small firm IDs (do not discover them by scanning hot tables), and UTC midnight timestamps with exact 30-day and one-year spans. Example, replace IDs/dates using the same snapshot windows on both environments:

```sh
psql -X -v large_firm=28 -v small_firm=REPLACE \
  -v from_30='2026-12-02 00:00:00' -v from_year='2026-01-01 00:00:00' \
  -v end_at='2027-01-01 00:00:00' -v all_from='1970-01-01 00:00:00+00' \
  -f prod01.sql
# staging only: same arguments, plus -v confirm_staging_prebuild=on -f staging01.sql
```

The `REPLACE` ID must be an integer. Review windows: the 30-day and 365-day elapsed spans give 31 and 366 inclusive day buckets in the example, matching `numberOfUnitsInclusive`. The year example assumes a 365-day year; for other dates, including leap-year spans, choose a 365-day elapsed window to match `days=365`; timestamp bounds for Documents Loaded/hourly are inclusive. Time Saved is `[epoch, end)` with an empty previous `[epoch, epoch)` window, MATTER and top 10. Supply epoch as shown; this is the service's all-time window. Hourly uses firm default timezone (NULL zone bind) and the year window. Literal timestamp types follow the builders: Documents Loaded uses timestamp without time zone and the session is UTC; hourly/Time Saved use timestamptz. Capture output securely: plans can expose firm IDs, estimates and schema details. Each statement is bounded by a 30s server timeout, lock timeout 2s, read-only transaction, and stops on first error; no planner settings are forced. A timeout is a finding, not a pass. Run separately if a failure prevents subsequent plans.

## Review

Compare each MR-base and candidate pair on the **same database/index state**, with total estimated costs alongside each other; base Documents Loaded uses `count(id)`, candidate `count(*)` and provenance anti-join. Hourly and Time Saved base omit provenance. The population changes, so costs and actual rows are not semantic equivalence tests. Compare before/after prebuild separately, not as though SQL alone changed.

For candidate documents and Time Saved expect `Index Only Scan using idx_court_document_firm_id_created_at`, and envelope anti-probes using `idx_court_envelope_firm_id_id` with firm and id index conditions. Reject document/envelope sequential or bitmap scans and full-firm envelope hash scans per review; do not treat any arbitrary index scan as success. For hourly expect `idx_court_envelope_firm_id_created_at`, index-only after prebuild. Before prebuild the old envelope indexes do not cover flags, so candidate probes may fetch heap tuples/use index scans. Even with covering indexes actual index-only heap fetches depend on visibility map, cache and vacuum; record them and buffers, loops, actual times, estimates, and never-executed nodes. Empty previous windows can legitimately leave branches unexecuted. Explain estimates are not timings. Historical firm 28 all-time base cost ~2.26M and hourly year heap-read ~13s are context, not current measurements or thresholds.

The staging run can read millions of rows, spill and compete for I/O/CPU despite read-only mode; the 30s limit may cancel it and read-only statements can still create temporary spill files. No assumptions about production data distribution, statistics, visibility, role/view privileges, actual index state, largest firm, deployment version or selected plans have been verified. This is a manual capture recipe, not proof of merge readiness. The spec's forced-planner small fixture establishes eligibility only.
