# ForgeFlow architecture

## Research assistant

The [agent guide](docs/handover/AGENTIC_AI_ROADMAP.md) describes the tool loop, migration, public API and recovery rules. The API owns admission, selection and cancellation. The worker owns the model, tool dispatch and evidence verification.

```mermaid
sequenceDiagram
    participant UI as Chat
    participant API as NestJS
    participant DB as PostgreSQL
    participant W as Worker
    participant P as Provider
    UI->>API: Question, selected documents, idempotency key
    API->>DB: Commit message, run and outbox
    API-->>UI: 202 with run ID
    DB-->>W: Outbox via BullMQ
    W->>DB: Claim renewable lease
    loop While funded and active
        W->>DB: Reserve budget and mark dispatch
        W->>P: Ask for one decision
        P-->>W: Tool or finish
        W->>DB: Persist response before applying it
        W->>DB: Run scoped reads and record evidence
    end
    opt Sufficient evidence and budget
        W->>P: Generate using verified sources
        P-->>W: Structured draft
        W->>DB: Store draft and recheck citations
    end
    W->>DB: Publish answer or abstention while owner
    UI->>API: Poll activity and request cited passage
```

## Phase 3E workflow runtime

The application has three processes and three shared packages. The API owns HTTP authentication and admission. The worker owns extraction, embeddings and model calls. PostgreSQL is authoritative for state and evidence.

```mermaid
flowchart LR
  Web[Next.js console] --> API[NestJS API]
  API --> DB[(PostgreSQL + pgvector)]
  API --> Files[Private document storage]
  DB --> Relay[Worker outbox relay]
  Relay --> Queue[Redis + BullMQ]
  Queue --> Worker[Worker processors]
  Worker --> Files
  Worker --> DB
  Worker --> Gemini[Gemini adapters]
```

`packages/contracts` defines validated DTOs, node configs and model output schemas. `packages/workflow-core` performs pure graph, publication and runtime compatibility checks. `packages/database` owns Prisma, repositories, migrations and private storage access. Entry points and tests are indexed in the [codebase guide](docs/handover/CODEBASE_GUIDE.md).

## From upload to searchable evidence

1. The API authenticates the caller and checks workspace upload permission before multipart processing. It enforces file limits, validates the upload and stores private bytes under a server-controlled key. The document and ingestion outbox record are persisted together.
2. A worker claims the document, reads the shared private storage and extracts text from PDF, Markdown or plain text. Page-aware chunks retain offsets, hashes and provenance. The Gemini adapter embeds one chunk per request with bounded concurrency.
3. A successful finalization makes chunks available to retrieval. Searches restrict both documents and chunks to the execution workspace and require ready documents with compatible embeddings. Stable ordering and whole-chunk inclusion keep context reproducible for a given result set.
4. PostgreSQL stores the retrieval checkpoint including the exact rendered context. Redis delivery and execution return data exclude passage text and model output. Protect database access and backups accordingly.

See [RAG implementation](docs/handover/AI_RAG_IMPLEMENTATION.md) for limits and trust boundaries.

## Admission and execution

Publication creates an immutable version. The API checks membership, accepts a version and idempotency key and persists the execution with its outbox record. A relay sends work to BullMQ. The worker acquires an execution lease and loads the pinned version. Duplicate delivery does not authorize a second active run. Heartbeats and recovery handling cover interrupted workers.

The graph validator accepts more shapes than the executable `linear-v1` profile. Its four supported paths are defined in [runtime compatibility](packages/workflow-core/src/runtime-compatibility.ts).

```text
INPUT → TRANSFORM → OUTPUT
INPUT → LLM → OUTPUT
INPUT → TRANSFORM → LLM → OUTPUT
INPUT → RAG → TRANSFORM → LLM → OUTPUT
```

The last shape binds the same question and retrieved context into the prompt. Only that shape supports `responseMode: grounded_rag_answer`. Existing plain-text workflows retain their behavior. The structured mode provides both `text` and `grounded` output fields. An OUTPUT mapping chooses what is returned.

## Recovery and trust boundaries

| Situation                              | Required behavior                                                                                                                                                     |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fresh grounded generation              | Re-read every included chunk under the owning workspace and verify document readiness, content, provenance, rendered context and transform binding before generation. |
| Empty retrieval                        | Return deterministic insufficient evidence with no citations and skip the LLM invocation.                                                                             |
| Stored model response                  | Check the request fingerprint and persisted response, parse the draft and rebuild verified citations without another provider call.                                   |
| Completed checkpoint                   | Revalidate the evidence, transform, LLM output, durable invocation where applicable and mapped OUTPUT. Reject inconsistent state.                                     |
| Uncertain generation                   | Preserve uncertainty and prevent automatic replay. A new intentional request is a separate decision.                                                                  |
| Unsupported graph or invalid citations | Fail closed. Do not silently downgrade to a plain-text answer.                                                                                                        |

At-least-once delivery allows duplicate jobs. No exactly-once guarantee extends to an external provider. The UI uses bounded polling for status. Redis events and logs are unsuitable as an evidence store.

## Deployment boundary

The checked-in development Compose configuration supplies PostgreSQL and Redis. API and worker must see the same private document root. Use trusted origins and secure cookies for production. Gemini keys belong only in the worker environment. Public deployment still needs operational validation, retention controls and spending limits.

## Background

The original [architecture decisions](docs/adr/) document the engineering foundation.
