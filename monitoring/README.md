# Monitoring

Dashboard definitions for the backend's Grafana instance, provisioned from this directory
rather than edited ad hoc in the UI.

## Why this exists (#990)

Previously there was no dashboard JSON in the repo at all, and no process stopping someone
from editing the live Grafana dashboard directly in the UI. Those edits never made it back
into Git, so anyone standing up a new environment from the repo got a dashboard that looked
nothing like the one actually in use — and there was no way to even detect that drift had
happened, short of eyeballing both side by side.

This directory fixes that two ways:

1. **The dashboard is provisioning-only.** `grafana/provisioning/dashboards/dashboards.yaml`
   sets `allowUiUpdates: false`. A dashboard edited in the Grafana UI can still be changed
   *in that browser session*, but it is never persisted — a page reload, a Grafana restart,
   or the next 30-second provisioning sync reverts it to exactly what's in
   `dashboards/trustflow-overview.json`. The committed file is the only way a change becomes
   permanent, which is what makes it the actual source of truth instead of just a snapshot
   someone has to remember to re-export.
2. **A drift check exists as a backstop.** `scripts/check-dashboard-drift.js` diffs a live
   Grafana instance against the committed JSON and exits non-zero on a mismatch. It's for
   catching the case `allowUiUpdates: false` doesn't cover — an instance provisioned before
   this change, from a stale checkout, or with provisioning accidentally disabled.

## Layout

- `dashboards/` — the dashboard(s) themselves. `trustflow-overview.json` covers HTTP traffic
  and error rate, database query errors, rate limiter rejections, webhook/outbox delivery
  outcomes, IPFS unpin failures, Redis persistence-fallback counters, the gig expiry sweep,
  and the Soroban event indexer's backlog (ledger lag and permanently lost ledgers) — all
  sourced from metrics already exported at `/metrics`
  (see `backend/src/monitoring/metrics.service.ts` for the full set). The error-ratio panel
  excludes the `/health*` and `/metrics` routes from both numerator and denominator, so
  high-volume, always-successful health checks and scrapes don't dilute the user-facing error
  rate (#1104).
- `grafana/provisioning/` — Grafana's dashboard-provider and datasource config.
- `prometheus/prometheus.yml` — a minimal scrape config for local use.
- `docker-compose.monitoring.yml` — optional local Grafana + Prometheus stack for working on
  the dashboard. Not used in CI, and separate from the root `docker-compose.yml` (which is
  scoped to backend runtime dependencies only).
- `scripts/check-dashboard-drift.js` — the drift-check script described above.
- `prometheus/alerts.yml` — alert rules. Each carries a `priority` label (P1/P2/P3) as well
  as `severity`.
- `alertmanager/alertmanager.yml` — routes alerts by priority and time of day (#1106).

## Alert priority and paging (#1106)

| priority | business hours     | outside business hours                  |
| -------- | ------------------ | --------------------------------------- |
| P1       | page               | page                                    |
| P2       | page               | non-paging channel                      |
| P3       | non-paging channel | held, sent when business hours start    |

Business hours are 09:00-18:00 UTC, Monday to Friday, in `alertmanager.yml`. The backend's own
dependency alerts (`health.dependency_alert` webhooks) apply the same tiers and send
`priority` and `urgency` (`high` = page, `low` = don't) with every alert; their hours come
from `ALERT_BUSINESS_HOURS`, `ALERT_BUSINESS_DAYS` and `ALERT_TIMEZONE`, and
`ALERT_CHECK_PRIORITIES` changes a check's tier. Keep the two in step.

## Synthetic webhook delivery check (#1105)

When `SYNTHETIC_WEBHOOK_URL` and `SYNTHETIC_WEBHOOK_SECRET` are set, the backend queues a
signed synthetic event through the outbox every `SYNTHETIC_WEBHOOK_INTERVAL_MS` and waits for
it at its own standing endpoint, `POST /synthetic/webhook-delivery/receiver`. Results are
exported as `synthetic_webhook_delivery_up`, `synthetic_webhook_checks_total`,
`synthetic_webhook_delivery_duration_seconds` and
`synthetic_webhook_last_check_timestamp_seconds`, alerted on in `alerts.yml`, and shown at
`GET /synthetic/webhook-delivery` (503 when failing or stale). The synthetic event is only
ever delivered to that endpoint, never to real subscribers.

## Changing the dashboard

Edit `dashboards/trustflow-overview.json` directly and commit it — do not rely on exporting
JSON from a UI edit, since UI edits aren't persisted. To preview a change locally:

```bash
npm --prefix backend run dev
docker compose -f monitoring/docker-compose.monitoring.yml up -d
open http://localhost:3000   # admin / admin
```

## Running the drift check

Not part of CI (it needs network access to a live Grafana instance CI doesn't have) — run it
on a schedule instead, e.g. a nightly cron job or a scheduled GitHub Actions workflow:

```bash
GRAFANA_URL=https://grafana.internal GRAFANA_API_KEY=glsa_xxx \
  node monitoring/scripts/check-dashboard-drift.js
```
