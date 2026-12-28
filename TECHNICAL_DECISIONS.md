# FlowForge AI — Technical Decision Register

**Document Version**: 1.0.0  
**Status**: APPROVED BASELINE  
**Milestone**: 1F-B1

---

## 1. Purpose

The Technical Decision Register serves as the central index and governance record for architectural and engineering choices made across the FlowForge AI platform.

Its primary objectives are:

1. **Clarity**: Document what technologies, architectures, and design patterns were selected and why.
2. **Context**: Explain the engineering trade-offs and alternatives evaluated.
3. **Traceability**: Clearly distinguish between choices that are **implemented and verified** versus choices that are **approved for future milestones**.
4. **Governance**: Provide a structured change-control process for modifying accepted technical decisions as the codebase evolves.

---

## 2. Decision Status Definitions

Every architectural and technology decision is classified under one of four statuses:

- **ACCEPTED**: The technical decision or architecture strategy is formally approved for the platform. _(Note: An ACCEPTED status indicates architectural consensus; it does not imply that the feature or infrastructure is already implemented in code)._
- **PROPOSED**: A candidate design or technology choice currently under evaluation, awaiting benchmarking or formal sign-off.
- **DEFERRED**: A technical choice intentionally postponed until a subsequent project milestone (e.g., exact cloud hosting provider, production performance thresholds).
- **SUPERSEDED**: A previously accepted decision that has been formally replaced by a newer Architecture Decision Record (ADR).

---

## 3. Technology Decision Register

The following register details the technology choices approved for FlowForge AI, their scope, architectural role, and actual implementation status in the codebase:

| Technology                       | Category            | Role in FlowForge AI                                                                                          | Verified Status / Version                                                   | Architecture Status                    |
| -------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | -------------------------------------- |
| **TypeScript**                   | Language            | Unified strict language across all frontend, backend, worker, and contract packages.                          | Installed: `6.0.3` (Monorepo root, extending `tsconfig.base.json`)          | **ACCEPTED** (Implemented)             |
| **Node.js LTS**                  | Runtime             | Server execution environment for API, worker, and build tooling.                                              | Runtime: `v26.12.1` LTS (pinned via `.nvmrc` and `engines`)                 | **ACCEPTED** (Implemented)             |
| **pnpm**                         | Package Manager     | Fast, deterministic workspace dependency management with strict isolation.                                    | Installed: `12.16.1` (pinned via `packageManager` and lockfile)             | **ACCEPTED** (Implemented)             |
| **Turborepo**                    | Monorepo Tooling    | High-performance task orchestration, caching, and upstream build dependency pipeline.                         | Installed: `2.11.10` (`turbo.json`)                                         | **ACCEPTED** (Implemented)             |
| **Next.js**                      | Frontend Framework  | React App Router frontend delivering the workflow editor canvas and dashboard.                                | Installed: `16.4.5` (`apps/web`)                                            | **ACCEPTED** (Foundation Implemented)  |
| **React**                        | UI Library          | Component hierarchy and interactive canvas rendering.                                                         | Installed: `19.3.1` (`apps/web`)                                            | **ACCEPTED** (Foundation Implemented)  |
| **React Flow**                   | UI Canvas           | Node-based visual graph builder for workflow authoring.                                                       | Planned for Phase 3 (`@xyflow/react`)                                       | **ACCEPTED** (Planned)                 |
| **NestJS**                       | Backend Framework   | Structured, modular API gateway enforcing validation, route prefixes, and DI.                                 | Installed: `12.3.2` (`apps/api`)                                            | **ACCEPTED** (Foundation Implemented)  |
| **PostgreSQL**                   | Relational Database | System of record for users, workspaces, workflows, immutable versions, executions, and `pgvector` embeddings. | Installed: `pgvector/pgvector:1.0.0-pg17-trixie` (`vector 1.0.0`, Prisma 7) | **ACCEPTED** (Implemented)             |
| **Prisma**                       | ORM                 | Type-safe database client, schema definitions, and automated SQL migrations.                                  | Installed: `7.9.1` (`@flowforge/database`, `@prisma/adapter-pg`)            | **ACCEPTED** (Implemented)             |
| **Redis**                        | In-Memory Store     | Backing store for BullMQ distributed job queues and future ephemeral SSE Pub/Sub.                             | Installed: `7.4-alpine` (`noeviction` for BullMQ; Pub/Sub Planned)          | **ACCEPTED** (BullMQ Implemented)      |
| **BullMQ**                       | Distributed Queue   | Persistent, at-least-once asynchronous task queue for worker dispatch and retries.                            | Installed: `6.7.16` (`apps/worker` OutboxRelay + Queue Worker)              | **ACCEPTED** (Implemented)             |
| **LangGraph**                    | AI Orchestration    | Stateful multi-turn agent coordination where cyclic reasoning loops are required.                             | Planned for Phase 4                                                         | **ACCEPTED** (Planned)                 |
| **Model Context Protocol (MCP)** | Tool Integration    | Official TypeScript SDK v2 for standard, sandboxed external tool execution.                                   | Planned for Phase 3 (`@modelcontextprotocol/sdk`)                           | **ACCEPTED** (Planned)                 |
| **Zod**                          | Validation          | Runtime schema validation for API payloads, LLM structured outputs, and tool schemas.                         | Installed: `4.x` (`@flowforge/contracts`)                                   | **ACCEPTED** (Implemented)             |
| **REST**                         | API Protocol        | Stateless HTTP interface for auth, CRUD, publishing, and async execution initiation.                          | Implemented: `/api/v1/*` (`apps/api` Phase 3B-A/3B-B/3D-A)                  | **ACCEPTED** (Implemented)             |
| **Server-Sent Events (SSE)**     | Live Streaming      | Unidirectional real-time event streaming from NestJS API to frontend canvas.                                  | Planned (UI uses bounded polling in Phase 3D-A)                             | **ACCEPTED** (Planned)                 |
| **Vitest**                       | Testing Framework   | High-performance ESM test runner for unit, integration, and process smoke testing.                            | Installed: `5.1.0` (All apps & packages)                                    | **ACCEPTED** (Implemented)             |
| **Docker**                       | Containerization    | Multi-stage container images for local Docker Compose and production deployment.                              | Compose: PostgreSQL 17 + Redis 7.4; App Dockerfiles Planned                 | **ACCEPTED** (Dev Harness Implemented) |
| **GitHub Actions**               | CI/CD               | Automated lint, format, typecheck, and live PostgreSQL/Redis integration validation.                          | Implemented: `.github/workflows/ci.yml`                                     | **ACCEPTED** (Implemented)             |

---

## 4. Architecture Decision Index

The platform maintains standalone Architecture Decision Records under [`docs/adr/`](file:///c:/Users/100ra/OneDrive/Desktop/FlowForge/docs/adr) to capture the context, trade-offs, and consequences of critical engineering designs:

| ADR ID       | Title                                    | Status       | Brief Rationale                                                                                                                                              | Link                                                                    | Implementation State                         |
| ------------ | ---------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------- | -------------------------------------------- |
| **ADR-0001** | Monorepo and Application Boundaries      | **ACCEPTED** | Enforces TypeScript monorepo with pnpm workspaces, Turborepo upstream pipeline, and strict public package boundaries (`@flowforge/contracts`).               | [ADR-0001](./docs/adr/0001-monorepo-and-application-boundaries.md)      | **Implemented & Verified**                   |
| **ADR-0002** | Asynchronous API and Worker Separation   | **ACCEPTED** | Decouples HTTP request handling from long-running execution; API enqueues via PostgreSQL outbox to Redis/BullMQ, independent worker processes execute tasks. | [ADR-0002](./docs/adr/0002-asynchronous-api-worker-separation.md)       | **Implemented (Outbox + BullMQ Phase 3D-A)** |
| **ADR-0003** | DAG Workflows and Immutable Versions     | **ACCEPTED** | Models workflows as acyclic graphs (DAGs) rejected at design time if cyclic; published workflows snapshot into immutable versions for auditability.          | [ADR-0003](./docs/adr/0003-dag-workflows-and-immutable-versions.md)     | **Implemented (Phases 2B–2C2)**              |
| **ADR-0004** | At-Least-Once Processing and Reliability | **ACCEPTED** | Designs for at-least-once queue delivery, idempotent node retries, and transactional outbox. Rejects false claims of exactly-once external side effects.     | [ADR-0004](./docs/adr/0004-at-least-once-processing-and-reliability.md) | **Core Implemented (Phases 2C-C3A–3D-A)**    |

---

## 5. Open Technical Decisions

The following architectural choices are explicitly marked as **OPEN** and await benchmarking, experimental spikes, or infrastructure selection during subsequent phases:

1. **Exact PostgreSQL & Redis Release Versions**:
   - _Status_: **OPEN PROPOSAL** (PostgreSQL 16.x / Redis 7.x proposed as baseline candidates).
   - _Resolution Strategy_: Specific minor release tags and container base images will be validated during Phase 2 setup.
2. **Conditional DAG Branch Join Semantics**:
   - _Status_: **OPEN DECISION** (Wait-all-active proposed default).
   - _Resolution Strategy_: Determine whether a converging node requires all incoming edges to complete (`AND` join) or triggers on the first active edge (`ANY` join). To be prototyped in `packages/workflow-core`.
3. **External Side-Effect Deduplication & Reconciliation**:
   - _Status_: **OPEN DECISION**.
   - _Resolution Strategy_: Because third-party APIs (e.g. GitHub comments) may lack native idempotency keys, evaluate capturing and persisting external response IDs to detect duplicate dispatches during worker retries.
4. **Credential Encryption Key Management**:
   - _Status_: **OPEN PROPOSAL** (AES-256-GCM with environment master key proposed for V1).
   - _Resolution Strategy_: Evaluate transition path to KMS (AWS KMS or HashiCorp Vault) for production deployments.
5. **Production Cloud Hosting Provider**:
   - _Status_: **DEFERRED** (Railway vs. AWS ECS vs. DigitalOcean App Platform).
   - _Resolution Strategy_: Multi-stage container builds will ensure vendor neutrality. Hosting provider selection will be finalized based on operational cost during Milestone 4.
6. **Execution History Purge & Retention Policy**:
   - _Status_: **OPEN PROPOSAL** (30-day default retention).
   - _Resolution Strategy_: Define whether older executions are soft-deleted, exported to cold S3 storage, or permanently pruned via scheduled background cron jobs.

### Phase 3D-B Addition — Durable LLM Invocation Ledger & Stateless Single-Request Gemini Adapter

- **Decision**: Use the official `@google/genai@3.11.1` Interactions API (`ai.interactions.create`) in stateless, non-streaming, single-hop mode (`store: false`, `stream: false`, `automatic_continuation: false`, `retries: { strategy: 'none' }`, `maxRetries: 0`) paired with an additive PostgreSQL `LlmInvocation` ledger (`@@unique([executionId, nodeId])`, SHA-256 `requestFingerprint`, lease-fenced `REQUEST_STARTED -> RESPONSE_STORED -> COMPLETED | OUTCOME_UNKNOWN | FAILED`).
- **Rationale**: External LLM requests are billable and cannot guarantee exactly-once remote execution. Persisting `REQUEST_STARTED` before transmission and `RESPONSE_STORED` before checkpoint completion prevents blind automatic replays after crashes, timeouts, or network drops, while keeping API keys and model IDs strictly inside the worker environment (`GEMINI_API_KEY`, `GEMINI_MODEL`).
- **Trade-off**: Crashing between committing `REQUEST_STARTED` and transmitting the HTTP request yields a conservative `OUTCOME_UNKNOWN` requiring an intentional new execution rather than automatic retry. Client-side `AbortSignal` prevents further local writes on lease loss/timeout but cannot guarantee server-side cancellation.

### Phase 3E-A Addition — `pgvector`, Per-Chunk `gemini-embedding-2`, and Exact Cosine Retrieval

- **Decision**: Upgrade PostgreSQL to `pgvector/pgvector:1.0.0-pg17-trixie` (`vector 1.0.0`, column `vector(768)` with `CHECK ("embeddingDimensions" = 768)`), store raw files privately behind `DocumentStorage` (`LocalPrivateDocumentStorage` enforcing absolute paths outside the detected source repository under `FLOWFORGE_STORAGE_ROOT`), pre-check PDF page counts via `unpdf@3.1.0` `getDocumentProxy` before extracting text (no OCR; proxy released on success/failure), chunk deterministically (`2000` chars max, `200` overlap), embed **one chunk per `embedContent` call** (bounded concurrency `3`, coordinated batch `AbortController`) with `gemini-embedding-2` and task-prefixed text (`task: question answering | query: ...`, `title: ... | text: ...`), persist chunks in bounded 50-row parameterized batches (`15s` tx timeout), fail directly `PROCESSING -> FAILED` on final-attempt retry exhaustion, and query using exact parameterized cosine distance (`<=>`) filtered strictly by `workspaceId`, `Document.status = 'READY'`, `embeddingModel`, and `embeddingDimensions = 768`.
- **Rationale**: `gemini-embedding-2` aggregates multiple plain string inputs into a single vector per request and uses task-prefixed text instead of legacy `taskType`. Per-chunk calls preserve exact 1-to-1 ordering. Exact cosine scans guarantee 100% recall without small-dataset cross-tenant approximate HNSW filter under-recall.
- **Trade-offs & Limitations**: Scanned PDFs fail explicitly with `OCR_NOT_SUPPORTED`; switching embedding models or dimensions requires re-embedding all documents; local filesystem storage is single-host until an S3-compatible `DocumentStorage` adapter is introduced; `gemini-embedding-001` fallback is intentionally prohibited.

### Phase 3D-B.1 Addition — Shared Runtime Compatibility Gate, Atomic Preflight Rejection & Auth Origin Matrix

- **Decision**: Centralize current linear execution compatibility in `@flowforge/workflow-core` (`validateWorkflowRuntimeCompatibility`, profile `linear-v1`), enforce it inside `ExecutionRepository.createExecutionRequest` strictly after authorization, tenant-scoped version lookup, and idempotent replay matching (HTTP `422` `WORKFLOW_RUNTIME_UNSUPPORTED`), add a dedicated `ExecutionLifecycleRepository.rejectPendingExecutionPreflight` (`PENDING -> FAILED` with `rejectionPhase: 'preflight'`) rather than broadly adding `FAILED` to `PERMITTED_EXECUTION_TRANSITIONS[PENDING]`, and enforce `OriginValidationGuard` across `register`, `login`, `refresh`, and `logout` with `AUTH_REQUIRE_ORIGIN_FOR_COOKIE_POST` locked `true` in production.
- **Rationale**: Eliminates duplicated shape validation across web/API/worker, stops new unsupported executions from entering `PENDING` forever while still permitting valid DAG publication and legacy idempotent replay, resolves legacy `PENDING` executions deterministically without fabricating node results or weakening general state transitions, and closes CSRF/login-CSRF gaps on cookie-issuing auth endpoints without depending on CORS or an existing refresh cookie.

### Phase 3E-B.1 Addition — First-Class `RAG` Node Contracts, Shared Retrieval Bounds & Trust Separation

- **Decision**: Add `RAG` as an approved `WorkflowNodeType` (`8` total) in `@flowforge/contracts` with strict `RagNodeConfigSchema` (query via `RagQueryBindingSchema`, optional unique `documentIds`, `topK`, `minSimilarity`, `maxContextChars`) and bounded `RagRetrievalResultSchema` (context string, chunk metadata/scores/page numbers, `retrievedCount`, `isEmpty`, `truncated`, `embeddingModel`, `embeddingDimensions: 768`). Lift `MIN_RETRIEVAL_TOP_K`, `DEFAULT_RETRIEVAL_TOP_K`, `MAX_RETRIEVAL_TOP_K`, and `RETRIEVAL_MIN_SIMILARITY_MIN`/`MAX` into `@flowforge/contracts` as the single source of truth re-exported by `@flowforge/database`. Keep `RAG` excluded from `SUPPORTED_LINEAR_RUNTIME_NODE_TYPES` during Phase 3E-B.1.
- **Rationale**: Avoids duplicated limits and circular dependencies between `@flowforge/contracts` and `@flowforge/database`; keeps `workspaceId`, credentials, raw embeddings, and storage paths strictly outside authored graph definitions; enforces explicit empty-result semantics (`retrievedCount: 0, isEmpty: true, chunks: [], context: ""`, non-whitespace `context` when non-empty), aggregate chunk content budget (`RAG_MAX_CONTEXT_CHARS_MAX`), cosine score consistency (`RAG_COSINE_SCORE_TOLERANCE = 1e-6`), non-whitespace `embeddingModel`/`contentHash`, and `endOffset >= startOffset`; notes that four-node `INPUT -> RAG -> LLM -> OUTPUT` graphs demonstrate static validity only (grounded Q&A requires both the original question and retrieved context, and prompt delimiters alone cannot guarantee protection against document-based prompt injection); and prevents premature execution before Phase 3E-B.2 implements the worker executor.

### Phase 3E-B.2 Addition — Grounded Linear `RAG` Worker Execution, Tie-Breaker Ordering & Failure Observability

- **Decision**: Enable only `INPUT -> RAG -> TRANSFORM -> LLM -> OUTPUT` in `linear-v1` (`validateWorkflowRuntimeCompatibility` + `planLinearWorkflow`), keeping `INPUT -> RAG -> LLM -> OUTPUT`, `INPUT -> RAG -> OUTPUT`, `INPUT -> RAG -> TRANSFORM -> OUTPUT`, and branching RAG shapes rejected. Add `, c."id" ASC` as a unique deterministic tie-breaker in `DocumentRetrievalRepository.searchSimilarChunks`. Implement `RagNodeExecutor` reusing `GeminiEmbeddingProvider.embedQuery` and `DocumentRetrievalRepository.searchSimilarChunks`, validating embedding metadata and cosine score consistency across all returned rows before budget truncation, sanitizing display names in `[Source N | ...]` headers, enforcing `maxContextChars` (including headers and `\n\n---\n\n` separators) plus `RAG_MAX_CONTEXT_CHARS_MAX`, validating via `RagRetrievalResultSchema`, and reusing `COMPLETED` `NodeExecution` checkpoints on expired-lease recovery. Map `RAG_PROVIDER_NOT_CONFIGURED`, `RAG_PROVIDER_FAILED`, and `RAG_RETRIEVAL_FAILED` to BullMQ `UnrecoverableError` while recording accurate `retryable` metadata inside `ExecutionFailureInput`.
- **Rationale**: Requiring the intermediate `TRANSFORM` node ensures both the original user question and delimited retrieved context flow to `LLM` without altering `LlmNodeConfigSchema` or letting retrieved document text enter `systemInstruction`. Adding `c."id" ASC` guarantees reproducible ordering across documents with equal distance and `chunkIndex`. Validating metadata across all returned rows prevents isolation or scoring bugs from hiding behind context truncation. Keeping `RAG_*` terminal in BullMQ matches `DeterministicWorkflowRunner`'s terminal `FAILED` persistence (avoiding futile `ALREADY_TERMINAL` retries) while retaining `retryable` classification for future automatic retry policies.
- **Trade-offs & Limitations**: Read-only `RAG` nodes may re-execute on attempt 2 if a worker crashes after `embedQuery` finishes and before `completeNodeAttempt` commits; `resolveLlmPromptText` does not impose an additional runtime length cap on upstream reference prompts (only `MAX_NODE_OUTPUT_BYTES` bounds persisted node outputs); prompt delimiters remain defense-in-depth rather than a complete prompt-injection guarantee.

### Phase 3E-B.2.1 Addition — BullMQ Payload Minimization, Grounded Data-Flow Check, Single-Layer Retries & Prompt Cap

- **Decision**: (1) Return only minimal `{ action, executionId, outboxEventId, status, reason? }` acknowledgements from `processExecutionQueueJob` / `ExecutionQueueWorker` (never `ExecuteWorkflowResult`). (2) Validate grounded RAG data dependencies inside `validateWorkflowRuntimeCompatibility` (`UNGROUNDED_RAG_WORKFLOW`): `LLM.prompt` must reference a single `TRANSFORM` `template_string` output key whose effective (last-write-wins) rule contains `node_output.<rag>.context` AND either the exact matching query reference (normalizing `input.<field>` vs `node_output.<input>.<field>`) or the trimmed literal query inside a contiguous text segment run. (3) Disable `@google/genai`'s default `5`-attempt `embedContent` retry loop via `httpOptions: { retryOptions: { attempts: 1 } }` and perform bounded (`3` attempts) equal-jitter exponential backoff (`200ms` base, `2,000ms` cap, abort-aware) strictly inside `RagNodeExecutor` for transient read-only embedding and DB errors (keeping exhausted runs terminal `FAILED` / `UnrecoverableError`). (4) Enforce `RAG_RESOLVED_PROMPT_MAX_CHARS = 40,000` inside `DeterministicWorkflowRunner.executeLlmNode` strictly for grounded RAG workflows before `beginInvocation` / `generateText`.
- **Rationale**: Prevents private document chunks, workflow outputs, and prompts from persisting in Redis `returnvalue` / `QueueEvents`. Guarantees API admission, worker preflight, and shared compatibility reject ungrounded `INPUT -> RAG -> TRANSFORM -> LLM -> OUTPUT` graphs identically. Eliminates hidden `3 × 5 = 15` multiplicative SDK retries while preserving single-layer retry ownership, lease cancellation, and zero retries on permanent errors or uncertain LLM calls. Blocks `template_string` segment amplification before creating `LlmInvocation` records or incurring LLM token usage without breaking existing non-RAG workflows.

### Phase 3E-B.2.2 Addition — Unicode Literal Word Boundaries & Fail-Closed RAG Retry Classification

- **Decision**: Replace substring literal-query matching in `runtime-compatibility.ts` with Unicode word-boundary matching (`[\p{L}\p{M}\p{N}_]`, surrogate-pair safe, contiguous text runs only). Add optional `transientNetwork` boolean metadata on `EmbeddingProviderError` (`GeminiEmbeddingProvider`) without changing existing `retryable` behavior for document ingestion, and tighten `RagNodeExecutor` to retry only explicitly transient embedding errors (`EMBEDDING_RATE_LIMITED`, `EMBEDDING_TIMEOUT`, `EMBEDDING_PROVIDER_UNAVAILABLE` with HTTP `5xx` or `transientNetwork: true`) and established transient Prisma/PostgreSQL/socket codes (`P1001`, `P1002`, `P1008`, `P1017`, `P2024`, `P2034`; SQLSTATE `08000`, `08001`, `08003`, `08004`, `08006`, `40001`, `40P01`, `53300`, `55P03`, `57P01`, `57P02`, `57P03`; socket `ECONNRESET`, `ECONNREFUSED`, `ETIMEDOUT`, `EPIPE`, `EAI_AGAIN`, `UND_ERR_*`).
- **Rationale**: Prevents partial-word false positives such as literal `"text"` matching `"Context:"` (or `"cafe"` matching NFD `"cafe\u0301"`). Eliminates blind retries of unknown, programming, permission, syntax, or validation errors while keeping document-ingestion retries and terminal execution idempotency intact.

---

## 6. Change-Control Process

To preserve architecture integrity, technical decisions recorded in this register or in `docs/adr/` must follow a disciplined, lightweight change process:

```text
1. Problem Identification
   └── Identify the concrete technical limitation, scalability bottleneck, or requirement gap.

2. Alternative Comparison
   └── Formulate at least two alternative approaches, evaluating engineering complexity,
       performance impact, and compatibility with the monorepo boundary model.

3. Developer Consensus
   └── Obtain explicit approval from the lead developer before committing to new dependencies
       or structural changes.

4. ADR & Documentation Update
   └── Create a new ADR (or mark an existing ADR as SUPERSEDED) and update
       TECHNICAL_DECISIONS.md, PRD.md, and ARCHITECTURE.md accordingly.
```

---

_End of Technical Decision Register._
