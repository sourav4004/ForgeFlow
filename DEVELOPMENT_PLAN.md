# ForgeFlow development plan

## Current checkpoint · Phase 3E

The product goal is a research assistant that can investigate questions across private workspace documents. This plan supersedes the original visual automation roadmap in the historical PRD. The existing workflow console and supported linear profiles remain useful for compatibility and debugging.

| Delivered                 | What can be demonstrated                                                                                              |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Contracts and persistence | Validate graphs, publish immutable versions, scope operations to a workspace and persist execution history.           |
| Asynchronous execution    | Admit work idempotently, relay outbox records, handle duplicate deliveries and recover from stored checkpoints.       |
| Document ingestion        | Upload text, Markdown or PDF, follow ingestion status and persist chunks with embeddings.                             |
| Retrieval and answers     | Search ready documents, assemble bounded context, verify structured citations and abstain with insufficient evidence. |
| Verification              | Run offline regressions, isolated service integrations and a synthetic grounded check with fake SDK clients.          |

The outstanding optional check is real Gemini generation against the structured grounded schema. Keep its result separate from local tests and from any later answer-quality study. Remote CI must be checked against the pushed commit.

## Next priority · Phase 4

Deliver one [autonomous research agent MVP](docs/handover/AGENTIC_AI_ROADMAP.md) using the current worker and database. Start with a two-paper comparison fixture, the three read-only tools and an executable end-to-end test. Keep one bounded decision loop, a persisted step timeline and verifiable citations. Require workspace checks, limits and cancellation from the first demonstration.

Defer workflow canvas expansion, more orchestration services, general-purpose tool execution and long-term memory. Preserve all four supported legacy runtime shapes.

## After the demo

1. Assemble a versioned evaluation set with passage labels, paired comparisons, unanswerable questions and adversarial documents. Measure evidence coverage, answer support, abstention, latency and cost per run.
2. Compare vector search with hybrid retrieval or reranking only when measured misses warrant it. Keep an unchanged baseline and report regressions.
3. Add user-controlled conversation context and retention once scope, deletion and isolation are defined. Improve citation inspection and accessibility using observed user friction.
4. Before public deployment, validate private storage durability, backups and restores, TLS, secret handling, per-user quotas, provider spending controls and failure monitoring on the intended host.

Use one API, one worker and the current data services until measurements justify additional infrastructure.
