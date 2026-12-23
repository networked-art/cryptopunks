# networked-punks-predictor

Nightly worker that predicts the 24-hour sale value of every CryptoPunk and
publishes the results back to the indexer's database.

Each run trains a gradient-boosted model on historical V2 sales, derives V1
valuations from the V2 estimate times a live liquidity multiplier, and writes a
per-Punk forecast — quick-sale price, fair value, a p10/p50/p90 band, and a
24-hour sale probability — into the `offchain` schema. The indexer serves those
rows at `GET /predictions/v2/:id` and `GET /predictions/v1/:id`.

The V1/V2 liquidity multiplier compares recent human-Punk sales on both sides.
Alien, Ape, and Zombie premiums remain in the per-Punk V2 estimate. Their sales
do not set the market-wide sale ratio for ordinary Punks. Market-context inputs
report the sale cohort and its sample counts separately from total sale volume.

V2 sale probabilities form a cumulative curve: 24 hours cannot exceed seven
days, and seven days cannot exceed 30 days. An equal-weight isotonic projection
enforces that ordering, with all horizons served at the database's six-decimal
precision. V1 uses its own 24-hour heuristic and does not inherit V2 seven-day
or 30-day estimates. The training metrics for independent horizon regressors
precede this serving correction; evaluate the final curve separately.

## Data source

The predictor has **no data of its own** — it reads everything live from the
indexer's Ponder views at run time:

- It connects to the **same database as the indexer** (`DATABASE_URL`) and reads
  the stable `PONDER_VIEWS_SCHEMA` views (`punks` by default): `events`,
  `listings` / `v1_listings`, `punk_bids` / `v1_punk_bids`, `market_bids`,
  `punk_traits`, `punk_visuals`, `punk_colors`.
- Every run uses a `data_cutoff` of "now", so it always trains on whatever the
  indexer has synced up to the moment training starts. There is no cache or
  snapshot — if the indexer lags chain head, the predictor inherits that lag.

So a fresh run only reflects new market activity once the indexer has indexed
it. Make sure `../indexer` is running and synced before reading anything into
the model.

## Requirements

- Python 3.12 (`>=3.12,<3.13`)
- [uv](https://docs.astral.sh/uv/)
- A reachable indexer database (see `../indexer`)

## Setup

```sh
uv sync                 # install dependencies into .venv
cp .env.example .env    # then point DATABASE_URL at your indexer DB
```

`.env` is loaded automatically when present. Configuration:

| Variable                      | Default          | Purpose                                                              |
| ----------------------------- | ---------------- | ------------------------------------------------------------------- |
| `DATABASE_URL`                | —                | Postgres URL of the indexer DB. Required.                           |
| `PONDER_VIEWS_SCHEMA`         | `punks`          | Schema holding the indexer's published views.                       |
| `PREDICTOR_RUN_ON_START`      | `true`           | `serve` trains once immediately before scheduling. `run` ignores it.|
| `PREDICTOR_SCHEDULE_HOUR_UTC` | `3`              | UTC hour for the nightly `serve` run.                               |

`DATABASE_PRIVATE_URL` and `PREDICTOR_DATABASE_URL` are accepted as fallbacks
for `DATABASE_URL`, in that order.

## Running

Train once and store a new prediction run, then exit:

```sh
uv run punk-predictor run
```

Run the nightly scheduler (this is the container's default command):

```sh
uv run punk-predictor serve                 # train on start, then nightly at hour 3 UTC
uv run punk-predictor serve --hour-utc 5 --no-run-on-start
```

Each run prints its `run_id`, row count, and promotion decision, e.g.:

```
stored prediction run 20260602T232554Z-8c8dc619 with 20000 rows (kept inactive: does not beat the median baseline)
```

## Output

A run writes to four tables in the `offchain` schema, all keyed by `run_id`:

- `prediction_model_runs` — one row per run with metrics, config, and the
  `active` flag.
- `prediction_market_context` — the floor/bid/liquidity snapshot the run trained
  against.
- `punk_predictions` — one row per Punk (`quick_sale_wei`, `fair_value_wei`,
  `p10/p50/p90_sale_wei`, `sale_probability_24h`, `confidence`, plus driver,
  comp, trait-premium, and market-context JSON).
- `prediction_backtests` — the out-of-time model metrics and the baseline
  metrics it is graded against.

### Promotion

Every run is stored, but only a promoted run becomes the one served. A new run
is promoted (and the previous active run superseded) when it:

1. has a holdout evaluation (`testCount > 0`),
2. matches or beats the median-price baseline on holdout median absolute percent
   error, or has a qualifying reservation signal that waives that baseline gate.

There is no regression gate against the previous run's frozen holdout score:
different runs use different evaluation windows. Methodology changes need a
separate comparison on the same chronological folds before deployment.

The first ever run is promoted unconditionally (bootstrap). A run that fails any
check is still stored as `superseded` — useful for inspection — but the live
predictions are left untouched.

## Tests

```sh
uv run pytest
```

## Live improvement cycles

`scripts/snapshot.py` exports a read-only, repeatable-read research snapshot
through the running production worker over SSH. Load the trusted
`.env.production` into the process environment first. SSH host-key verification
remains enabled. Snapshots contain private market history and must stay local in
the ignored `.evaluation/` directory. Only load pickle files from trusted sources.

`scripts/preflight.py` verifies access, source identity, worker state, prediction
counts, indexer freshness, and the public active run. It compares running source
with the deployed Git revision, so an unmerged local candidate is not mistaken
for production drift. Registry credentials and tokens are never written to its
local report. Load the same trusted production environment before running it.

When production SSH credentials are available on Framework, pass `--ssh-via-work`
to both preflight and snapshot. Commands run on `work` over the existing SSH
configuration, preserving strict host-key checks on both hops and streaming the
snapshot directly back. Danger targets, including resolving aliases, always use
this route. No credentials are copied. For an indexer whose public `/status`
route is unavailable, preflight accepts `--indexer-status-container NAME` to read
the same endpoint inside an explicitly selected container. Its report records
that source; public readiness, model agreement and the freshness limit still
apply. The current verified container is `ir-punks-app`.

```sh
python3 scripts/preflight.py .evaluation/YYYY-MM-DD-preflight.json
python3 scripts/snapshot.py .evaluation/YYYY-MM-DD.pkl.gz
uv run python scripts/evaluate_probability.py .evaluation/YYYY-MM-DD.pkl.gz --phase development --output experiments/YYYY-MM-DD-development.json
# Select a candidate using development results before opening the final fold.
uv run python scripts/evaluate_probability.py .evaluation/YYYY-MM-DD.pkl.gz --phase final --candidate coherent --output experiments/YYYY-MM-DD-final.json
```

The evaluator reconstructs incumbent labels using only sales observed at each
historical training origin. Candidate training excludes incomplete outcome
windows. Three 60-day development folds precede a separate 60-day final fold
whose 30-day labels are fully mature. Reports include Brier scores, calibration,
base-rate comparisons, cohort counts, paired daily-block uncertainty, snapshot
hashes, and realized errors from archived price predictions.

Keep the snapshot alongside its reports for exact reproduction. Record candidate
selection and acceptance criteria in `experiments/` before final evaluation.
Advance the windows with fresh data on later cycles. Keep the current production
model when a candidate fails the release criteria.

On later cycles, monitor only new price outcomes and newly matured probability
outcomes. Pass the previous final or monitoring report so the listing evaluation
starts at its end boundary. A shifted 60-day final fold would reuse known
outcomes and cannot be called a fresh holdout.

```sh
uv run python scripts/evaluate_probability.py .evaluation/YYYY-MM-DD.pkl.gz --phase monitor --previous-snapshot .evaluation/PREVIOUS-DATE.pkl.gz --previous-report experiments/PREVIOUS-REPORT.json --preflight .evaluation/YYYY-MM-DD-preflight.json --output experiments/YYYY-MM-DD.json
```

Monitoring evaluates the incumbent at observed listing asks and a base-rate
baseline. It includes mature sales and non-sales. It does not select candidates
or prove calibration of production probabilities at hypothetical quick-sale asks.
Use a separately registered experiment and new reserved outcomes for a model
change. A verified `--preflight PATH` is required to identify the deployed model's
serving rule. For 0.1.2, monitoring applies the live cumulative projection and
six-decimal rounding after the unchanged historical fit; 0.1.1 replay preserves
its raw classifier outputs. Reports retain raw scores separately for audit.
Unknown serving versions and unverified production access fail explicitly.

For V1 pricing changes, snapshots also contain archived V1/V2 forecasts and
market inputs. Replay from a known reference revision, using the original
full-precision multiplier from each forecast's drivers:

```sh
uv run python scripts/evaluate_v1.py .evaluation/YYYY-MM-DD.pkl.gz --reference-revision REFERENCE_COMMIT --human-cohort --full-run --output experiments/YYYY-MM-DD-v1.json
```

The full run builds both versions locally without database writes, checks that
V2 predictions are identical, and validates all 20,000 candidate outputs. The
historical replay reports individual regressions and distinct Punks, since many
sales of one Punk are not independent evidence.

To validate the serving-only probability correction on new, fully matured
listing outcomes and complete frozen runs:

```sh
uv run python scripts/evaluate_coherence.py .evaluation/YYYY-MM-DD.pkl.gz --previous-report experiments/PREVIOUS-REPORT.json --reference-revision REFERENCE_COMMIT --full-run --output experiments/YYYY-MM-DD-coherence.json
```

This workflow compares the same fitted incumbent before and after projection;
it changes no training labels or parameters. It checks database precision, price
identity across both standards, and preservation of V1's 24-hour heuristic.

## Deployment

The worker deploys with [Kamal](https://kamal-deploy.org) (`config/deploy.yml`,
built from `../Dockerfile.predictor` with the repo root as context). It runs on
the indexer's host and joins the `shared` Docker network so it can reach the
`indexer-db` container.

Configure `.env.production` from `.env.production.example` (it provides
`DEPLOY_HOST`, `DOCKER_REGISTRY_USERNAME`, and the production `DATABASE_URL`),
export `KAMAL_REGISTRY_PASSWORD`, then from this directory:

```sh
set -a; source .env.production; set +a
kamal deploy
```

To recompute the model in production immediately without redeploying, run the
one-off `run` command inside the live worker container:

```sh
kamal app exec --reuse "uv run punk-predictor run"
```

This trains against the indexer's current data and applies the same promotion
gate as a scheduled run.
