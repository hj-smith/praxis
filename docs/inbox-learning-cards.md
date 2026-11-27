# Inbox research and learning cards

The organizer's second pass builds learning cards alongside the graph. It does
not write propositions, graph ledgers, grades, or review schedules. Original
captures and their fetch status remain unchanged. Web research uses the already
configured local Magpie gateway; no separate search API key is required.

## Enable on an installation

1. Use the app's existing custom OpenAI-compatible endpoint editor to connect
   the Magpie endpoint and authorize its authentication mode. Discover or
   register the exact model ID `auto/deepseek-v4.1-flash` there. The research
   worker uses `piModels()` and `piEngineForSpec()`; it never opens a separate
   provider configuration or credential file. Model-slot changes are unnecessary.
2. Set the following environment variables in the **app server's** environment
   before starting that installation. Do not point a test instance at live data.

   | Variable | Default | Meaning |
   | --- | --- | --- |
   | `LH_RESEARCH_MODEL` | `auto/deepseek-v4.1-flash` | Exact registered model ID; no fallback model |
   | `LH_RESEARCH_PROVIDER` | unset | Optional exact app provider ID; the existing custom endpoint uses `custom` |
   | `LH_RESEARCH_DAILY_CALLS` | `30` | UTC daily attempt cap, persisted across process restarts; `0` prevents calls and page fetches |
   | `LH_DATA_DIR` | existing app default | All captures/cards/budgets/locks live beneath this data root |

   Without a provider override, exactly one registered provider must expose the
   requested model ID. Zero or multiple candidates leave the card pending.
   A catalog entry alone cannot guarantee that the endpoint is reachable.
3. The existing organizer starts its nightly timer when the app starts.
   Captures schedule an organizer pass using its existing debounce. Successful
   organizer commits schedule research on a later event-loop turn; nightly
   organizer passes also retry pending cards. `LH_INBOX_NIGHTLY_HOUR` continues
   to control the nightly hour (02:00 server-local time by default).
4. To request research manually, call `POST /api/inbox/research` on the existing
   internal app API. It returns `{spoken,data:{status:"scheduled"}}` with HTTP
   202 and does not wait for research. Server integrations can call
   `scheduleInboxResearch()` or await `researchInbox()` from the server barrel.
   The latter is a background/manual hook, not a fast-request handler.

Research uses the existing local Magpie Responses endpoint with native `web_search`,
not a separately configured search API. The default research model is
`grok/grok-4.7@500k`; `LH_WEB_RESEARCH_MODEL` changes it and
`LH_RESEARCH_GATEWAY_URL` changes the gateway base URL (default loopback `/v1`).
Interpretation still uses `LH_RESEARCH_MODEL` / `LH_RESEARCH_PROVIDER` and the
existing app engine. Both model calls have a 120-second timeout.

Only URLs present in native search/open-page records or citation annotations
become model-research sources. These sources carry `retrieval: model_citation`;
their excerpts are source-specific research notes, not verbatim page quotations.
Directly retrieved pages carry `retrieval: page_fetch`. Legacy sources without
this optional field remain readable. The writer preserves source citations vs
low-confidence model background and writes learner-facing text in Chinese.

Public-site proxy DNS mappings (including 198.18/15) are allowed; local/private
addresses remain blocked. NIST's public URL is usable with the machine's proxy DNS.

## Storage and idempotency

`capture/organization.json` clusters gain a deterministic SHA-256 `version` over
capture ID/kind/title/text/context/URL/attachment hash and sorted linked node IDs.
Processing timestamps, generated summaries, and capture ordering do not change
the version. Legacy clusters acquire versions during their next organizer pass;
reads/research can derive versions without rewriting them.

Cards live at `capture/cards/<escaped-cluster-id>.<version>.json`. They are
validated tagged objects with `status: pending | ready`. Ready cards include:

- `interpretation.what_it_says`: faithful capture-grounded summary claims;
- `key_concepts`, `background_context`, `web_research`, `common_misconceptions`;
- `self_test`: 3–5 questions, each with 1–5 answer key points;
- server-created `sources`: source ID, fetched URL, title, UTC `fetched_at`, and
  a short excerpt (up to 240 characters), with retrieval provenance.

Every claim, including question and answer claims, has a mandatory evidence
object: `capture` + item IDs, `source` + fetched source IDs, or
`model_background` + `confidence: low`. Summary claims must cite captures;
web-research claims must cite fetched sources. Unknown IDs, missing evidence,
unknown output fields, and excerpts absent from fetched text fail validation.
The system prompt requires sources to support their associated assertions and
requires low-confidence labeling for unsupported external facts. Structural
validation proves reference existence and excerpt fidelity; it cannot establish
that every model assertion is true or logically supported by the source.

`capture/cards/node-index.json` maps node IDs to current card identities and is
rebuilt under the research lease, including on passes that skip ready cards.
Historical version files remain available on disk. Read APIs select current
open-cluster versions from the organization snapshot, so stale index entries
cannot expose a superseded card after a crash or organizer change.

`research.lock` reuses the existing lease implementation: process single-flight,
cross-process exclusion, nonce fencing and stale-owner recovery after 15 minutes
or owner death. Writes assert ownership and use atomic file replacement. A
crash after writing a card but before writing its index is repaired by a later
pass without another call for the ready version. The whole pass must retain its
lease; a pass exceeding the lease stops at the next ownership check, and later
manual/nightly passes resume remaining versions. Scheduling during an in-flight
pass queues another pass for the newer snapshot.

`usage.json` tracks UTC day and reserved attempts. Attempts reserve budget before
fetching/calling; failed or interrupted attempts still consume that reservation.
Pending reasons are `model_unavailable`, `daily_cap`, and `generation_failed`.
Unavailable routing, endpoint errors, incomplete/invalid model output and schema
failures never replace a ready version with an invalid card. Pending versions
retry on later passes; ready versions cause no more model or page-fetch calls.

## Read surfaces and scope

- MCP `list_teaching_priorities` returns at most 20 open clusters/tickets with
  short card status/summary fields; `cluster_id` still returns at most 20 raw
  captures. Card summaries contain no self-test answer key fields.
- MCP `get_learning_card` requires exactly one `cluster_id` or `node_id` and
  returns `{spoken,data:{notice,cards}}`, with at most 20 current cards.
  **Read scope omits every `self_test[].answer_points` field** from both text
  content and structured content. Review/full scopes receive those fields.
  Scope comes from the authenticated MCP request, never a tool argument.
- Internal `GET /api/inbox/cards?cluster_id=...` (or `node_id=...`) is the app's
  trusted backend read path and returns full cards; the MCP boundary performs
  scope-specific projection. It inherits the existing internal API access model,
  and is not an independently exposed MCP endpoint.

Both MCP tools have minimum `read` scope. Neither research nor model calls occur
in these reads or in the manual API response. Card reads use `Cache-Control:
no-store`; MCP request plus body processing has a 2.6-second deadline.

## Untrusted input and resource limits

Captures/pages are serialized separately as `UNTRUSTED_CAPTURE_DATA` and
`UNTRUSTED_WEB_DATA`, distinct from the interpretation output. The fixed system
prompt treats all fields as data, including apparent role changes or delimiter
text. The single completion call receives no tools. Tool-call responses and
non-final/incomplete responses are rejected; nothing in page content is executed.
HTML scripts/styles/frames/embedded objects/templates/forms are removed and
remaining HTML becomes plain text. Read surfaces label model/source data as
untrusted; clients must treat returned strings as text.

Per cluster, limits are:

| Resource | Limit |
| --- | --- |
| Model | One native web-research call (3,500 output tokens) plus one interpretation (6,000 output tokens) per attempted version/pass; 120-second deadline each |
| Page attempts | Five, including failed/blocked attempts |
| Page network/body | 10 seconds per attempt including DNS/robots/redirects; 256 KiB streamed bytes; three followed redirects |
| Page extracted text | 12,000 characters/page |
| Robots | Five requests per cluster session; 32 KiB each; one cached response/origin |
| Capture context | First 20 captures; title/text/context capped at 300/1,500/1,000 characters, URL at 2,048 |
| Serialized model input | 180,000 characters |
| Discovered links | 20/page, still subject to the five page attempts |

Page requests use an identifying `LearnHarnessResearch` user agent, honor matching
robots Allow/Disallow groups and wildcard rules, and fail closed on unavailable
robots responses other than 404/410. Robots redirects fail closed. Page redirects
check robots for the new origin. HTTP(S) only; credentials in URLs and nonstandard
ports are rejected. Private, loopback and link-local destinations, including private mapped IPv6
addresses, are rejected. All DNS answers must be public;
the selected validated address is pinned into the HTTP connection while the
original hostname remains the Host/TLS name. Redirect destinations undergo the
same validation. No environment proxy or browser cookies are used.

## Offline verification

```powershell
npm test -- tests/learning-cards.test.ts tests/inbox-organizer.test.ts tests/capture.test.ts tests/mcp-auth.test.ts
npm run typecheck
npm run lint
npm test
node node_modules/tsx/dist/cli.mjs scripts/smoke-inbox-research.ts
```

The smoke creates and deletes a fresh temporary data root, injects fake model
and fetch adapters, runs the organizer/research chain, verifies persisted cards
and the node index, and reads through all three MCP scopes. It makes no real
network or model requests. The optional real DeepSeek smoke requires an already
authorized app route and separate temporary input; no live provider configuration
or credentials need to be opened by an operator to run the offline checks.
