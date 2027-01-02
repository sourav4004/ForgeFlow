# Phase 4 · Research assistant

The primary workspace experience is `/app/research`. The assistant investigates a question over one to five selected READY documents. It stores the conversation, exposes a timeline of observable actions and opens verified passages. The existing linear workflow profiles remain available. The Gemini adapter has offline SDK tests. **Live Gemini validation is pending.**

## Demonstrate the assistant without paid calls

1. Use [local setup](LOCAL_SETUP.md) with fresh dedicated development services, a private storage directory, and separate API and worker shells. Set `FLOWFORGE_AGENT_MODE=demo` in **both** before launch. Leave Gemini credentials unset. Demo is rejected when the API or worker has `NODE_ENV=production`.
2. Build, apply migrations to the intended development database and start API, worker and web as documented. Register, create a workspace, then upload [Sable](../../apps/worker/fixtures/research/a.md) and [Juniper](../../apps/worker/fixtures/research/b.md) in Documents. Wait for READY. Keep [the decoy](../../apps/worker/fixtures/research/decoy.md) outside this workspace.
3. In Research check the demo label, select both papers and send the question below. Open the timeline, click a numbered citation and check its passage. Ask “What limitations did they report?” Refresh and reopen the thread. Send a new question and cancel during processing.
4. Check that Sable uses paired replay while Juniper uses a crossover study. They disagree about the effect of synonym expansion on Bridge-40. A timing result and a memory measurement cannot establish a contradiction.

> Compare these two research papers, identify their methodological differences, explain where they disagree and cite relevant passages.

Demo uses local lexical vectors and a deterministic planner that chooses actions from the question and previous results. It extracts supporting sections from actual stored passages. It is tailored to these fixtures. Use a separate corpus and worker for Gemini. The model identifier on vectors prevents mixing embedding spaces. Changing mode does not re-embed existing documents. Demo disables live generation in that worker, including for legacy workflows.

## Architecture

```mermaid
flowchart LR
  User[Research UI] -->|JWT and selected IDs| API[NestJS]
  API -->|admission transaction| P[(PostgreSQL and pgvector)]
  P -->|outbox| B[BullMQ research jobs]
  B -->|runId| W[Worker agent runner]
  W -->|lease and steps| P
  W -->|decision or final request| M[Gemini or local demo]
  M -->|one decision or draft| W
  W --> T[Read-only tools]
  T --> P
  User -->|poll or inspect citation| API
```

The existing TypeScript worker owns a bounded loop outside the workflow interpreter. This keeps authorization, costs and recovery in one process without adding services. `AgentDelivery` relays `AGENT_RUN_REQUESTED` onto the existing Redis instance under the configured execution queue name plus `-research`. Each worker processes at most two research jobs concurrently, subject to configured concurrency. BullMQ payloads and results contain a run ID. PostgreSQL holds private data including messages, validated decisions, intermediate embeddings, evidence and final drafts. Protect backups accordingly.

## Admission and recovery

Migration `20270101000000_add_research_agent` adds four tables. `Conversation` belongs to a workspace and user. `Message` stores bounded user or assistant text and verified citations. `AgentRun` binds actor and conversation with a composite foreign key and links input and output messages to that conversation. It pins the selection, mode, prompt version, limits and deadline on admission and model on claim. A unique workspace/actor/key index protects retries. A partial unique index allows one pending or running request per conversation. `AgentStep` has a unique run/ordinal, fingerprint, sanitized summary, provider state, usage, timing and private result or evidence. Indexed lease and deadline scans support recovery.

```mermaid
stateDiagram-v2
  [*] --> PENDING: atomic message, run and outbox
  PENDING --> RUNNING: claim lease
  PENDING --> FAILED: deadline or delivery failure
  RUNNING --> RUNNING: renew or reclaim and reconstruct
  RUNNING --> COMPLETED: verified answer or abstention
  RUNNING --> FAILED: invalid, unavailable or exhausted
  RUNNING --> OUTCOME_UNKNOWN: unresolved provider dispatch
  PENDING --> CANCELLED
  RUNNING --> CANCELLED
```

A worker claims a 15-second lease and renews every 750 ms. Recovery also sweeps pending runs older than 15 seconds and expired running leases. Lease-token checks fence writes. A repeated delivery cannot claim an active or terminal run. Cancellation closes active steps, revokes ownership and blocks late publication. Abort signals interrupt supported calls. A provider may charge for work already dispatched.

Before each plan, query embedding or final dispatch the ledger commits counters and `REQUEST_STARTED`. It persists successful responses as `RESPONSE_STORED` before applying them. Recovery checks ordered fingerprints, rebuilds observations from steps and revalidates evidence. It consumes a saved response without dispatching again. An unresolved start yields `OUTCOME_UNKNOWN` even if a crash may have preceded the network call. Only a new deliberate request should retry that investigation. One classified transient database read retry is allowed in tool execution. Model retries are disabled.

## Decision loop and tool registry

The runner takes the last three completed exchanges in the same user's conversation, up to 400 characters per message. It omits prior answers whose document scope exceeds the current selection. Earlier questions remain context. History and retrieved text are untrusted and cannot authorize actions or serve as citations.

The worker builds Gemini function declarations from [strict Zod contracts](../../packages/contracts/src/agent-tools.ts). It manually dispatches one validated decision at a time through [ResearchTools](../../apps/worker/src/agent/tools.ts). The SDK receives the preceding function call and its result. Opaque Gemini signatures live only in process memory. After restart, unsigned Gemini 3 observations are supplied as data. Hidden reasoning is never part of the ledger or timeline.

| Tool               | Inputs                                                                           | Output and serialized limit                                                                      |
| ------------------ | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `document_list`    | Offset 0–4, limit 1–5                                                            | Selected READY IDs, names and next offset, 5,000 characters                                      |
| `workspace_search` | Query up to 500 characters, optional subset, topK 1–5, topic and corrective flag | Ranked run handles, document metadata, page, excerpt and similarity, 9,000 characters            |
| `read_passage`     | Previously issued handle in this run                                             | Chunk text up to 2,000 characters, identity, page, offsets and hash, 6,000 serialized characters |

`finish({sufficient})` is a control decision. The model can request more evidence or stop. The server supplies the actor, workspace, selected IDs, run, deadline, counters and cancellation signal. It rejects parallel or unknown calls, extra arguments, invalid handles and unauthorized documents. Repeated actions are detected using normalized queries and sorted filter IDs. A second search on the same document selection consumes the rewrite allowance even if the flag is omitted.

### Evidence and publication

Search embeds the query and invokes `DocumentRetrievalRepository` with authoritative filters. The run registry uses stable run/chunk handles, checks document and hash consistency, and records the query, iteration, topic, rank order and provenance with each hit. A repeated chunk cannot displace its original entry. The runner gives each document one passage before additional hits, then trims the tail to fit 12,000 content characters and the remaining token allowance. It assigns `source-N` labels to that final ordering. The verifier checks current READY records, workspace, metadata and content hashes before generation and again before publication.

All multi-document questions require evidence and citations for **every** selected document. This conservative choice can cause abstention even when a narrower answer is possible. Empty or insufficient support produces the standard insufficient-evidence message. Invalid citations fail closed. Phase 3E structured verification resolves only supplied IDs, checks inline source markers against verified citations and binds source details to the database. Membership proves provenance. A reader still needs to assess entailment. The writer is instructed to distinguish methods, contradictions and incomparable metrics.

### Defaults and cost

Each Gemini planning or final generation request gets up to 45 seconds, capped by the time left on the original 90-second run deadline. The SDK and local abort timer use the same request budget. Agent query embeddings get the lesser of 15 seconds and the remaining run time. Document ingestion precedes admission and has its own timer. Neither a new turn nor recovery resets the run clock.

An unavailable provider before dispatch gives a configuration or availability message. A 503 or 504 after dispatch leaves the outcome uncertain. The UI preserves the question, explains the interruption and allows a deliberate new request. Refresh and redelivery never replay the uncertain operation. A new request may incur another charge.

Set lower ceilings in the API with `FLOWFORGE_AGENT_MAX_` followed by `ACTIONS` (6), `SEARCHES` (3), `REWRITES` (1), `TURNS` (7), `GENERATIONS` (1), `SECONDS` (90) or `TOKENS` (16,000). The deadline includes queue wait. A search consumes an action and a separate embedding attempt. Planning reserves at least 3,000 tokens for generation or more for representative evidence. Gemini estimates include schemas, framing, input and output allowance (768 planning, 1,536 final). If a full plan would encroach on the protected final reserve, the worker re-estimates with 384 planning tokens and admits only a fitting request. Reported total usage replaces reservations when available. Estimates can differ from actual billing. Overshoot prevents further model use. These controls do not enforce an account-wide spending cap.

## HTTP API

All routes below are relative to `/api/v1/workspaces/:workspaceId`. Use an authenticated bearer session. Membership and private ownership are checked on each operation. Admission requires `execution:start`. Use cursor pagination on lists, messages and steps. The web app polls at most 60 times per cycle, initially every 1.2 seconds then every 2.2 seconds.

| Method and suffix                          | Behavior                                                                                                                                                                                   |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /conversations`                      | Create with a title up to 120 characters                                                                                                                                                   |
| `GET /conversations`                       | List owned threads and current mode                                                                                                                                                        |
| `GET /conversations/:conversationId`       | Messages and latest run                                                                                                                                                                    |
| `POST /agent-runs`                         | Require `Idempotency-Key`, question up to 2,000 characters, unique documentIds and optional conversationId. Return HTTP 202 and durable run details. Omit conversationId for a new thread. |
| `GET /agent-runs/:runId`                   | Status, selected IDs, timestamps, mode and stop reason                                                                                                                                     |
| `GET /agent-runs/:runId/steps`             | Ordered public activity, counts and elapsed times                                                                                                                                          |
| `POST /agent-runs/:runId/cancel`           | Cancel owned pending or running work                                                                                                                                                       |
| `GET /agent-runs/:runId/sources/:sourceId` | Resolve a verified citation against the current authorized passage                                                                                                                         |

Throttle limits per minute are 12 admissions, 20 thread creations, 30 cancellations and 180 by default. Private step bodies and raw prompts stay out of these operational summaries. The chat renders a safe subset of Markdown and uses authorized source requests on click.

## Reproduce evaluation

Use the [isolated runner](TESTING_AND_SECURITY.md#disposable-service-integration) after build and migration, before starting any relays. The harness requires empty users, workspaces and outbox on dedicated PostgreSQL 17. Leave CI and live flags unset. Inside that private network run

```sh
FLOWFORGE_DISPOSABLE_TEST=1 \
FLOWFORGE_TEST_DATABASE_URL=postgresql://postgres@postgres:5432/flowforge_test \
pnpm --filter @flowforge/worker eval:agent
```

The harness ingests the papers plus a separate owner's decoy, admits [20 questions](../../apps/worker/fixtures/research/questions.json), invokes the runner directly and reopens citations through the repository. It deletes only its synthetic records and temporary storage. The benchmark excludes queue and browser latency. Recall@5 uses the first five distinct retrieved document IDs in observation order. MRR uses the first relevant document. Both exclude unanswerable cases. Coverage is the fraction of expected document references cited. Completion requires the expected abstention decision, expected sources and fixture keywords. The two short papers each fit in a single chunk. Perfect scores here cannot predict retrieval quality on a larger collection. Demo tokens are unavailable.

### Passage ranking and agent behavior

Run the second command under the same isolation requirements after the smoke fixture has cleaned up.

```sh
FLOWFORGE_DISPOSABLE_TEST=1 \
FLOWFORGE_TEST_DATABASE_URL=postgresql://postgres@postgres:5432/flowforge_test \
pnpm --filter @flowforge/worker eval:corpus
```

The [labels](../../apps/worker/src/evaluation/corpus.ts) pair six papers with 46 questions spanning identifiers, numbers, comparisons, conflicting conclusions, follow-ups and missing facts. A foreign workspace contains tempting decoys. Check cleanup and inspect individual rows even when the process succeeds.

- **Deterministic fixture** runs the agent over scoped selections with threaded follow-ups. [Scoring](../../apps/worker/src/evaluation/metrics.ts) compares the first tool with its label, counts correct answer versus abstain decisions across all questions and reports missing-only successes separately. Citation validity checks provenance and inline references. Relevance counts matches to gold passages. Coverage counts distinct required passages cited per question, pooled across questions. Completion requires correct abstention, all gold passages and literal expected phrases, and valid citations. Extra valid citations can be irrelevant. These checks cannot grade entailment.
- **Real retrieval** uses actual ingestion and pgvector with local hashed lexical vectors. Rank all 36 in-scope passages for each standalone question without conversation history. Macro-average over 41 answerable questions. Recall divides top-five hits by required passages, precision divides by five and reciprocal rank uses the first hit anywhere in the ranking. Four manually reformulated queries have separate paired results. They do not measure autonomous rewriting.
- **Live reasoning** stays unmeasured. Offline latency reports mean and nearest-rank p95 inside the runner, excluding setup, queues and browser. Reservations are estimates. Actual model tokens are unavailable and external spend is zero.

### Separate live check

The isolated live harness shares five planning and final dispatches per rolling 61 seconds, with a separate 100-slot embedding window. Verify these limits and remaining project quota before use. The scheduler sees only this process. It waits before recording a new invocation, counts actual sends and checks cancellation and the original deadline. Waiting consumes run time and never retries a failed call. Rejection diagnostics report only allowlisted IDs, categories, counts, timing and pre-dispatch budgets. Missing usage keeps the reservation. A successful offline signed-response fixture verifies the transition to generation without establishing live model quality.

Only after fresh authorization, build in a private disposable runner with the same empty migrated database and no consumers. Keep CI flags unset. Supply a worker-only `GEMINI_API_KEY` through a secret source and explicitly set `GEMINI_MODEL`. Retain [gemini-3.8-flash](https://aistudio.google.com/docs/models/gemini-3.8-flash) subject to project quota and [lifecycle](https://aistudio.google.com/docs/deprecations). Confirm [pricing](https://aistudio.google.com/docs/pricing) and restrict provider access. With the two disposable variables above exported, set `FLOWFORGE_LIVE_AGENT=1` for one invocation of `pnpm --filter @flowforge/worker test:live-agent` only. Never include this in CI.

The check ingests only Sable and Juniper, then asks one comparison. Budget up to 13 POSTs across two document embeddings, three query embeddings, seven plans and one final generation. Identical query vectors are reusable only within this evaluation. No fallback or automatic retries. Inspect sanitized request counts, status, millisecond limits and elapsed times, tool order, both sources, citation checks and paper-specific answer markers. Marker matching may miss paraphrases. Missing usage or cost stays unknown. Standard paid estimates are separate from actual billing. Save only sanitized output, check `cleaned` and empty tables, and destroy only dedicated resources. Stop on failure or uncertainty and reconcile usage before considering another run.
