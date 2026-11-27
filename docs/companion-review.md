# Companion question review

The app owns the question review state under `LH_DATA_DIR/review`. MCP exposes
`learner_snapshot`, `get_review_queue`, and `record_review` without starting a
session or calling a model. Read tokens receive only the snapshot among these
three tools; review and full tokens receive all three.

Queues carry `created_at` and expire after 24 hours. An answer timestamp must be
between queue creation minus 120 seconds and server time plus 120 seconds.
Accepted ahead-of-server timestamps are clamped to server time before storage.
Replaying an `event_id` returns its original result. A different event ID for an
already recorded queue item returns the first result with `data.duplicate_item`
set to `true` and adds no scheduling event. A committed event replay remains
available after queue expiry; new submissions to expired queues return 410.

Errors retain the spoken/data envelope: `unknown_item` (404), `invalid_time`
(422), `queue_expired` (410), and retryable `busy` (503, Retry-After: 1). Invalid
non-time input returns 400. Queue files and unreferenced old item files are
pruned opportunistically. Full response text and audio references live in the
separate `review/responses` directory and are absent from the replay ledger.

The writer and recovery locks expire after 30 seconds even if a PID is still
alive. A lock owner checks its ownership token before releasing a lock.
Snapshots show a best hour only after at least five question attempts in that
hour bucket; paired proposition results count as one question attempt.

## Desktop compatibility and readiness

`GET /api/review` **no longer refreshes or fits the learner profile**. It uses
the saved profile, including only `profile.fsrs.weights` for scheduling, exactly
as the scheduling portion of commit `3b13173` did. Profile view, profile edits,
and explicit refit still refresh the profile. The baseline parity tests execute
the original source from `3b13173` to compare profile projections and scheduling
byte for byte with zero companion events and the same saved parameters.

MCP probes `GET /api/health`, a constant-time endpoint that reads no learning
records and does no FSRS replay. Production rollout needs an app rebuild/restart
and an MCP restart. Isolated development smokes precompile the API routes so
Next development compilation is excluded from request latency measurements.

## Isolated verification

Run `node --import tsx scripts/smoke-companion-review.ts` for a seeded ten-item
commute on MCP port 10013 and app port 10014. For a copied-data benchmark, set
`LH_REVIEW_COPY_FROM` to the learning data directory before running that command.
The helper copies only allowlisted chat, graph, profile, review, and recall-index
records to a fresh temporary directory; it excludes credentials, environment
files, keys, response payloads, and symlinks. All review writes target the copy.
The copied-data mode measures five snapshots, five queues, and one review write.
It sets `exclude_active_lessons=false` on that isolated copy so active lessons
do not prevent measuring a write. Both modes report per-call and p50/max
latencies, verify unchanged session counts, and stop their isolated servers.
