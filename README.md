# FlowForge AI

Multi-tenant workflow automation platform built in TypeScript, combining strict Zod graph contracts, static DAG publish-readiness verification, transactional PostgreSQL 17 persistence, and a deterministic worker runtime.

## What Works Today (Phase 3A + 3B-A + 3B-B + 3C + 3D-A + 3D-B + 3D-B.1 + 3E-A)

- **Functional Web Console & Visual Editor (`@flowforge/web`, Phase 3C + 3D-A)**: Next.js 16 + React 19 application on port `3000` integrated with `@flowforge/api`, `@flowforge/contracts`, and `@flowforge/workflow-core`:
  - **Authentication & Sessions**: Registration (`/register`), login (`/login`), and sign-out backed by short-lived in-memory access JWTs + `HttpOnly` refresh cookies (`credentials: 'include'`), single-flight concurrent `/auth/refresh` deduplication on page reload/`401` retry, protected `/app/*` routes, and safe internal redirect normalization.
  - **Workspaces & Overview**: Tenant workspace discovery/switching (`OWNER`/`ADMIN`/`MEMBER` role badges, active selection scoped cleanly) and workspace creation (`/app/workspaces`), plus live Overview dashboard metrics and recent activity (`/app`).
  - **Workflows, Visual Draft Canvas & Immutable Snapshots**: Workflow creation (starter `INPUT -> TRANSFORM -> OUTPUT` pipeline, empty graph, or uninitialized SQL `NULL` draft) (`/app/workflows`), modular interactive SVG+HTML workflow editor (`/app/workflows/:workflowId`) supporting adding/moving/removing/connecting `INPUT`, declarative `TRANSFORM` (`json_pick`, `json_set`, `template_string`, `math_op`), and `OUTPUT` nodes with live `WorkflowGraphSchema` + `validateWorkflowPublishReadiness` diagnostics, explicit `Clear Draft` (`null`), draft saving (`PATCH`), role-gated read-only `MEMBER` enforcement, transactional publishing (`201 created` vs `200 reused_latest`), and read-only version snapshot inspection (`/app/workflows/:workflowId/versions/:versionId`).
  - **Execution Initiation, Live Polling & Node Checkpoints**: Mandatory client `Idempotency-Key` request launcher (with automatic key rotation on input/version changes and `409` conflict reporting) returning `HTTP 202`, workspace/workflow execution filtering and pagination (`/app/executions`), and detail views (`/app/executions/:executionId`) displaying bounded automatic polling while `PENDING`/`RUNNING`, `Node Checkpoints` (`/nodes`), sequence-ordered `ExecutionEvent` timeline, computed final `output` (`COMPLETED`), or sanitized failure details (`FAILED`), stopping background timers automatically on terminal states and component unmount.

- **Authentication & Sessions (`@flowforge/api`, Phase 3B-A)**: Email/password registration (`POST /api/v1/auth/register`) with Argon2id hashing, credential verification (`POST /api/v1/auth/login`), short-lived `HS256` JWT access tokens, HttpOnly opaque refresh cookies (`Path=/api/v1/auth`) backed by PostgreSQL `AuthSession` rotation and reuse-triggered family revocation (`POST /api/v1/auth/refresh`, `POST /api/v1/auth/logout`), Origin/Referer validation with non-wildcard CORS, process-local in-memory rate limiting, and `GET /api/v1/auth/me` via `JwtAuthGuard` + `@CurrentActor()`.
- **Functional Backend APIs (`@flowforge/api`, Phase 3B-B + 3D-A)**: Bearer-authenticated, workspace-scoped REST endpoints using `@flowforge/database` repositories:
  - Workspaces: `POST /api/v1/workspaces`, `GET /api/v1/workspaces`, `GET /api/v1/workspaces/:workspaceId`
  - Workflows & Immutable Versions: `POST /api/v1/workspaces/:workspaceId/workflows`, `GET /api/v1/workspaces/:workspaceId/workflows`, `GET /api/v1/workspaces/:workspaceId/workflows/:workflowId`, `PATCH /api/v1/workspaces/:workspaceId/workflows/:workflowId`, `POST /api/v1/workspaces/:workspaceId/workflows/:workflowId/publish`, `GET /api/v1/workspaces/:workspaceId/workflows/:workflowId/versions`, `GET /api/v1/workspaces/:workspaceId/workflows/:workflowId/versions/:versionId`
  - Execution Initiation & History: `POST /api/v1/workspaces/:workspaceId/workflows/:workflowId/executions` (`Idempotency-Key` header required, returns HTTP `202` with `PENDING` `Execution` + transactional `OutboxEvent` picked up asynchronously by the worker relay), `GET /api/v1/workspaces/:workspaceId/workflows/:workflowId/executions`, `GET /api/v1/workspaces/:workspaceId/executions`, `GET /api/v1/workspaces/:workspaceId/executions/:executionId`, `GET /api/v1/workspaces/:workspaceId/executions/:executionId/nodes`, `GET /api/v1/workspaces/:workspaceId/executions/:executionId/events`
  - Role matrix (`WORKSPACE_PERMISSION_MATRIX`): `OWNER` and `ADMIN` can mutate drafts, publish versions, and start executions (`execution:start`); `MEMBER` is read-only (`workspace:read`, `workflow:list`, `workflow:read`, `execution:read`). Non-members and missing workspace IDs fail closed with HTTP `403`.
- **Tenant-Safe Persistence, Publishing & Worker Leases (`@flowforge/database`)**: Workspace creation & isolation, role-gated draft CRUD (`OWNER`/`ADMIN`/`MEMBER`), immutable `WorkflowVersion` snapshots, atomic `Execution` + `OutboxEvent` creation, leased outbox claiming (`eventTypes` filter support), `ExecutionLifecycle` transitions with durable `RUNNING` lease fencing (`leaseOwner`, `leaseToken`, `leaseExpiresAt`) and reclaim sweeps, per-node checkpoints, and `ApprovalRequest` audit persistence.
- **Asynchronous Execution Engine & Deterministic Linear Runtime (`@flowforge/worker`, Phase 3A + 3D-A)**: `FlowForgeWorkerService` connects PostgreSQL (`OutboxDeliveryRepository` + `ExecutionLifecycleRepository` + `NodeExecutionRepository`) with Redis `7.4` / BullMQ:
  - `ExecutionOutboxRelay` polls due `EXECUTION_REQUESTED` outbox rows (`FOR UPDATE SKIP LOCKED`), submits minimal reference payloads (`{ schemaVersion, outboxEventId, executionId }`) with deterministic BullMQ `jobId`s before marking `PROCESSED`, and schedules bounded retries if Redis submission fails.
  - `ExecutionQueueWorker` consumes BullMQ jobs, validates job payloads (`UnrecoverableError` on malformed/deterministic/`EXECUTION_LEASE_LOST` failures), and invokes `DeterministicWorkflowRunner` with continuous `ExecutionLeaseHeartbeat` renewal (`EXECUTION_HEARTBEAT_INTERVAL_MS` < `EXECUTION_LEASE_DURATION_MS`) and mandatory DB-clock execution lease fencing (`leaseOwner`, `leaseToken`, `leaseExpiresAt > NOW()`) on every node checkpoint write, event append, and terminal transition — reloading authoritative `WorkflowVersion.definition` directly from PostgreSQL and skipping duplicate deliveries safely.
  - Periodic expired-lease sweep reclaims crashed `RUNNING` executions (`EXECUTION_LEASE_RECLAIMED`) and resumes from persisted `COMPLETED` node checkpoints while retrying failed/in-progress node attempts and fencing stale workers.
- **LLM Integration (Phase 3D-B, Gemini via `@google/genai@3.11.1`)**: Worker-only Interactions API adapter (`store: false`, `stream: false`, `automatic_continuation: false`, `retries: { strategy: 'none' }`, `maxRetries: 0`, bounded timeout + `AbortSignal`), strict Gemini-only `LlmNodeConfigSchema` (model ID and API key strictly excluded from workflow configs and API responses), additive `LlmInvocation` ledger (`20261219120000_add_llm_invocation_ledger`) enforcing `@@unique([executionId, nodeId])` and lease-fenced `REQUEST_STARTED -> RESPONSE_STORED -> COMPLETED | OUTCOME_UNKNOWN | FAILED` transitions so ambiguous timeouts/crashes never silently auto-repeat billable calls, linear shapes `INPUT -> LLM -> OUTPUT` and `INPUT -> TRANSFORM -> LLM -> OUTPUT`, and visual editor / safe plain-text response & token usage views.
- **Secure Document Ingestion & Vector Retrieval Foundation (Phase 3E-A, IN PROGRESS — `pgvector 1.0.0` + `gemini-embedding-2`)**:
  - **PostgreSQL + `pgvector`**: Upgraded Docker Compose and CI to `pgvector/pgvector:1.0.0-pg17-trixie` (`vector 1.0.0`), adding `20261220140000_add_documents_and_pgvector` (`DocumentStatus`, `Document`, `DocumentChunk` with `vector(768)` and `CHECK ("embeddingDimensions" = 768)`). Existing local Alpine volumes require a clean `pg_dump -Fc` → Debian `initdb` → `pg_restore` rebuild (do not blindly refresh collation versions).
  - **Private Storage & API**: `POST /api/v1/workspaces/:workspaceId/documents` (`HTTP 202`, `OWNER`/`ADMIN`), `GET .../documents`, and `GET .../documents/:documentId` (`OWNER`/`ADMIN`/`MEMBER`). Authorizes upload RBAC and storage readiness (`503`) before buffering multipart bytes, streams with configured `DOCUMENT_MAX_BYTES` (`10 MiB` default, returning `413` on oversize), validates optional `displayName`, extensions (`.pdf`, `.txt`, `.md`), MIME, executable/archive signatures, `%PDF-` magic bytes, and strict UTF-8, stores random UUID `.bin` files under `FLOWFORGE_STORAGE_ROOT` (outside the detected source repository) with compensating disk cleanup on DB failure, and never exposes `storageKey`, disk paths, API keys, or vectors.
  - **Async Worker Pipeline & Retrieval**: `DOCUMENT_INGESTION_REQUESTED` outbox rows dispatch through `DocumentIngestionOutboxRelay` -> BullMQ (`flowforge-document-ingestion`) -> `DocumentIngestionProcessor` (DB-clock lease fencing, distinct `skipped_ready`/`skipped_failed` outcomes, `unpdf@3.1.0` `getDocumentProxy` page-count pre-check up to `200` pages + proxy cleanup rejecting scanned PDFs with `OCR_NOT_SUPPORTED`, deterministic `2000`/`200` chunking, worker-only `@google/genai` `gemini-embedding-2` embedding **one chunk per call** at concurrency `3` with task-prefixed text, coordinated batch cancellation, redacted errors, and no `gemini-embedding-001` fallback) -> batched multi-row parameterized chunk upsert (`50` rows/query, `15s` tx timeout) + `READY`. Retryable failures release to `PENDING_INGESTION` while retries remain and transition directly `PROCESSING -> FAILED` on the final BullMQ attempt. `DocumentRetrievalRepository` executes exact parameterized cosine distance (`<=>`) strictly scoped by `workspaceId`, `status = 'READY'`, `embeddingModel`, and `embeddingDimensions = 768` (changing model/dimensions requires re-embedding all documents).
  - **Frontend Document Library**: Workspace-keyed `/app/documents` view cancels obsolete requests on workspace switch, validates uploads, shows status badges (`PENDING_INGESTION`/`PROCESSING`/`READY`/`FAILED`), page/chunk counts, bounded polling stopping on terminal status, and `MEMBER` read-only enforcement.
- **Execution Reliability & Authentication Hardening (Phase 3D-B.1)**:
  - Shared deterministic runtime compatibility validator (`validateWorkflowRuntimeCompatibility` in `@flowforge/workflow-core`, profile `linear-v1`) separating structural validity, publish readiness, and runtime compatibility (`INPUT -> TRANSFORM -> OUTPUT`, `INPUT -> LLM -> OUTPUT`, `INPUT -> TRANSFORM -> LLM -> OUTPUT`). Publishing valid unsupported graphs remains allowed.
  - Admission-time HTTP `422` (`code: 'WORKFLOW_RUNTIME_UNSUPPORTED'`) in `ExecutionRepository.createExecutionRequest` after auth, tenant-scoped `WorkflowVersion` lookup, and idempotent replay checks (zero `Execution`/`OutboxEvent` rows, idempotency key not consumed, legacy idempotent replays preserved).
  - Defensive worker preflight transition (`ExecutionLifecycleRepository.rejectPendingExecutionPreflight`, strictly `PENDING -> FAILED` with sanitized error and single `EXECUTION_FAILED` event, `rejectionPhase: 'preflight'`) so legacy/pre-existing unsupported executions never remain `PENDING` indefinitely while active/terminal rows remain protected and transient DB outages remain retryable.
  - Consistent `OriginValidationGuard` protection across `POST /api/v1/auth/{register,login,refresh,logout}` with strict normalized origin matching, no `Referer` override of untrusted `Origin`, mandatory origin checks in production (no refresh-cookie bypass), and startup rejection of `AUTH_REQUIRE_ORIGIN_FOR_COOKIE_POST=false` when `NODE_ENV=production`.
  - Frontend editor and execution launcher reuse `validateWorkflowRuntimeCompatibility` to distinguish `Invalid Draft`, `Publish Ready`, `Runtime Compatible`, and `Runtime Unsupported` independently for drafts and selected immutable versions, displaying HTTP `422` codes and actual replayed execution statuses.
- **Deferred to Phase 3E-B+ & Phase 4**: RAG workflow node & grounded generation (Phase 3E-B), OCR for scanned PDFs, S3-compatible object storage, general DAG branching/parallelism (`CONDITION`), join synchronization, automatic node retry policies, MCP tool execution, approval HTTP endpoints and `WAITING_FOR_APPROVAL` pause-resume, workspace member invitations, Redis Pub/Sub SSE streaming, Redis-backed API rate limiting, and full React Flow (`@xyflow/react`) 7-node visual canvas.

## Architecture Overview

```mermaid
flowchart LR
    subgraph Packages["Shared Packages"]
        C["@flowforge/contracts<br/>Zod 4 Graph & Node Configs"]
        W["@flowforge/workflow-core<br/>DAG & Publish-Readiness"]
        D["@flowforge/database<br/>Prisma 7 Repos, Outbox, Checkpoints"]
        C --> W --> D
    end

    subgraph Runtime["Apps"]
        API["@flowforge/api<br/>NestJS 12 (Auth, Workspaces, Workflows, Executions)"]
        WRK["@flowforge/worker<br/>OutboxRelay + BullMQ Consumer<br/>DeterministicWorkflowRunner"]
        WEB["@flowforge/web<br/>Next.js 16 Functional Console"]
    end

    PG[("PostgreSQL 17<br/>flowforge_dev / flowforge_test")]
    RD[("Redis 7.4<br/>BullMQ Queue (noeviction)")]

    D --> API
    D --> WRK
    C --> WRK
    W --> WRK
    C --> API
    C --> WEB
    W --> WEB
    WEB -->|HTTP + Credentials| API
    API --> PG
    WRK --> PG
    WRK <--> RD
```

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the full system model, target BullMQ/Redis runtime architecture, state machines, and repository security boundaries.

## Quickstart & Local Workflow Demo

### Prerequisites

- **Node.js** `26.x` and **pnpm** `12.x` (`corepack enable`)
- **Docker** (PostgreSQL 17 + Redis 7.4 containers)

### 1. Install & Start Local PostgreSQL 17 & Redis 7.4

```bash
pnpm install --frozen-lockfile
docker compose up -d
```

`docker compose up -d` starts `flowforge-postgres` (`pgvector/pgvector:1.0.0-pg17-trixie`, `127.0.0.1:5432`) and `flowforge-redis` (`redis:7.4-alpine`, `127.0.0.1:6379`, configured with `--appendonly yes --maxmemory-policy noeviction` for BullMQ safety). Before upgrading an existing volume from Alpine Postgres to Debian `pgvector`, take binary `pg_dump -Fc` backups of `flowforge_dev` and `flowforge_test`.

Deploy migrations once to the local disposable development database (`flowforge_dev`):

```powershell
# PowerShell example (use explicit local disposable connection string)
$env:DATABASE_URL="postgresql://postgres:flowforge_disposable_local_dev_only@127.0.0.1:5432/flowforge_dev?schema=public"
pnpm --filter @flowforge/database db:migrate:deploy
Remove-Item Env:DATABASE_URL -ErrorAction SilentlyContinue
```

### 2. Run the Phase 3A Deterministic Workflow Demo

`pnpm --filter @flowforge/worker demo` requires an explicit `FLOWFORGE_DEMO_DATABASE_URL` targeting `localhost` / `127.0.0.1` port `5432` and `flowforge_dev` (it never falls back to `DATABASE_URL` and refuses `flowforge_test`, port `5000`, or remote hosts):

> **Outbox & Async Dispatch Boundary**: After `ExecutionRepository.createExecutionRequest` creates a `PENDING` `Execution` + `OutboxEvent`, this demo directly invokes `DeterministicWorkflowRunner`. It bypasses outbox delivery (leaving `OutboxEvent.status = PENDING`), does not mark outbox rows `PROCESSED`, and does not prove asynchronous worker dispatch — no message broker (BullMQ/Redis) or outbox relay worker is implemented in Phase 3A.

```powershell
$env:FLOWFORGE_DEMO_DATABASE_URL="postgresql://postgres:flowforge_disposable_local_dev_only@127.0.0.1:5432/flowforge_dev?schema=public"
pnpm --filter @flowforge/worker demo
```

Example demo output (sample run against `flowforge_dev`):

```text
=== FlowForge AI — Phase 3A Deterministic Workflow Execution Demo ===
Database Target    : flowforge_dev (127.0.0.1:5432)
Workspace ID       : 7d339d37-82f7-4f52-a29d-a3f729b65e16 (phase3a-demo-06475c54)
Demo Owner User ID : 5413c5ae-cf96-46a1-aef8-342787ac3f78
Workflow ID        : 3f6abc1d-5f60-41cc-ac01-0e6b730b6c3c
Published Version  : 84be1a2c-c29f-4e64-988f-31be7eb37859 (v1)
Execution ID       : d3ad0c7f-1925-4537-a79a-8ed94950d8e4
OutboxEvent ID     : ff76a2e5-0b57-4f54-9c7b-22080120a5e5
OutboxEvent Status : PENDING (demo invokes runner directly; bypasses outbox delivery — no broker/relay yet)
Idempotency Key    : demo-run-06475c54
Execution Status   : COMPLETED
Executed Nodes     : input-1 -> tx-score -> output-1
Execution Input    : {"repository":"flowforge/core","changedFiles":6,"divisor":2,"metadata":{"author":"ada","branch":"feat/deterministic-runtime"}}
Computed Output    : {"author":"ada","riskRatio":3,"repository":"flowforge/core","summaryText":"[FlowForge Demo] PR review for flowforge/core (6 files)","pipelineStage":"phase-3a-deterministic-demo","weightedFiles":18}
Node Checkpoints   :
  - input-1 [INPUT] attempt=1 status=COMPLETED output={"divisor":2,"metadata":{"author":"ada","branch":"feat/deterministic-runtime"},"repository":"flowforge/core","changedFiles":6}
  - tx-score [TRANSFORM] attempt=1 status=COMPLETED output={"author":"ada","riskRatio":3,"summaryText":"[FlowForge Demo] PR review for flowforge/core (6 files)","pipelineStage":"phase-3a-deterministic-demo","weightedFiles":18}
  - output-1 [OUTPUT] attempt=1 status=COMPLETED output={"author":"ada","riskRatio":3,"repository":"flowforge/core","summaryText":"[FlowForge Demo] PR review for flowforge/core (6 files)","pipelineStage":"phase-3a-deterministic-demo","weightedFiles":18}
Execution Events   :
  - #1 EXECUTION_STARTED
  - #2 NODE_ATTEMPT_STARTED
  - #3 NODE_ATTEMPT_COMPLETED
  - #4 NODE_ATTEMPT_STARTED
  - #5 NODE_ATTEMPT_COMPLETED
  - #6 NODE_ATTEMPT_STARTED
  - #7 NODE_ATTEMPT_COMPLETED
  - #8 EXECUTION_COMPLETED

Optional scoped cleanup command:
  pnpm --filter @flowforge/worker demo:cleanup -- --workspace-id 7d339d37-82f7-4f52-a29d-a3f729b65e16 --user-id 5413c5ae-cf96-46a1-aef8-342787ac3f78
```

### 3. Start the FlowForge API Locally

Required secrets and database settings are validated strictly at startup with zero weak defaults (see [`apps/api/.env.example`](./apps/api/.env.example)):

```powershell
# PowerShell example targeting local flowforge_dev after running migrations
$env:NODE_ENV="development"
$env:PORT="4000"
$env:DATABASE_URL="postgresql://postgres:flowforge_disposable_local_dev_only@127.0.0.1:5432/flowforge_dev?schema=public"
$env:AUTH_JWT_SECRET="<at-least-32-character-high-entropy-secret>"
$env:AUTH_JWT_ISSUER="flowforge-api"
$env:AUTH_JWT_AUDIENCE="flowforge-clients"
$env:AUTH_TRUSTED_ORIGINS="http://localhost:3000"
$env:AUTH_COOKIE_SECURE="false"
pnpm --filter @flowforge/api build
node apps/api/dist/main.js
```

Once running on `http://localhost:4000/api/v1`, core endpoints include auth (`/auth/*`), workspaces (`/workspaces`), workflow drafts & immutable publishing (`/workspaces/:workspaceId/workflows/*`), and execution requests & event history (`/workspaces/:workspaceId/executions/*`). Stateless JWT access tokens remain valid until their short configured expiration even after logout revokes the refresh session.

Example Phase 3B-B workflow flow (curl / JSON payloads):

```text
POST /api/v1/workspaces
Headers: Authorization: Bearer <accessToken>
Body:    { "name": "Core Engineering", "slug": "core-engineering" }
201:     { "id": "<workspaceId>", "name": "Core Engineering", "slug": "core-engineering", "role": "OWNER", ... }

POST /api/v1/workspaces/:workspaceId/workflows/:workflowId/executions
Headers: Authorization: Bearer <accessToken>, Idempotency-Key: run-001
Body:    { "workflowVersionId": "<versionId>", "input": { "repository": "flowforge/core", "changedFiles": 4 } }
202:     { "idempotencyStatus": "created", "outboxEventId": "<outboxId>", "execution": { "id": "<executionId>", "status": "PENDING", ... } }
```

> **Note**: `POST .../executions` persists `Execution (PENDING)` + `OutboxEvent (PENDING)` atomically and returns `202 Accepted` without executing workflow nodes synchronously inside the HTTP request. Error responses return consistent sanitized JSON (`400`, `401`, `403`, `404`, `409`, `413`, `429`, `500`) without SQL or stack trace disclosure.

### 4. Start the FlowForge Async Worker Locally

Configure PostgreSQL and Redis connection strings (see [`apps/worker/.env.example`](./apps/worker/.env.example)) and run `@flowforge/worker` to continuously relay `EXECUTION_REQUESTED` outbox rows into BullMQ, execute published `INPUT -> TRANSFORM -> OUTPUT` workflows, and sweep expired `RUNNING` leases:

```powershell
# PowerShell example targeting flowforge_dev + Redis DB 0
$env:NODE_ENV="development"
$env:DATABASE_URL="postgresql://postgres:flowforge_disposable_local_dev_only@127.0.0.1:5432/flowforge_dev?schema=public"
$env:REDIS_URL="redis://127.0.0.1:6379/0"
$env:WORKER_ID="flowforge-worker-local"
pnpm --filter @flowforge/worker build
node apps/worker/dist/main.js
```

### 5. Start the FlowForge Web Console Locally

Configure the web API base URL (see [`apps/web/.env.example`](./apps/web/.env.example)) and run `@flowforge/web` on `http://localhost:3000` alongside `@flowforge/api` on `http://localhost:4000` (with `AUTH_TRUSTED_ORIGINS=http://localhost:3000`) and `@flowforge/worker`:

```powershell
# PowerShell example targeting the local API on http://localhost:4000/api/v1
$env:NEXT_PUBLIC_API_BASE_URL="http://localhost:4000/api/v1"
pnpm --filter @flowforge/web dev
```

Or run the compiled production web build:

```powershell
$env:NEXT_PUBLIC_API_BASE_URL="http://localhost:4000/api/v1"
pnpm --filter @flowforge/web build
pnpm --filter @flowforge/web start
```

- **Session Model**: Access JWTs stay strictly in browser memory (never `localStorage`/`sessionStorage`), while `HttpOnly` refresh cookies (`credentials: 'include'`) restore sessions on reload with single-flight `/auth/refresh` deduplication.
- **Editor & Execution Boundaries**: The visual canvas supports creating, connecting, and editing `INPUT`, declarative `TRANSFORM`, and `OUTPUT` nodes (other node kinds are preserved read-only on canvas). Initiating an execution submits `Idempotency-Key` and polls `GET .../executions/:executionId`, `/nodes`, and `/events` automatically until the worker persists a terminal state (`COMPLETED`, `FAILED`, or `CANCELLED`).

## Technologies Used

- **Language & Runtime**: TypeScript `6.0.3` (strict mode, NodeNext ESM), Node.js `26.x`
- **Monorepo & Build**: pnpm `12.16.1` workspaces, Turborepo `2.11.10`, ESLint `10`, Prettier `3.9`
- **Database, Queue & ORM**: PostgreSQL `17` (`pgvector/pgvector:1.0.0-pg17-trixie`, `vector 1.0.0`), Redis `7.4` (`redis:7.4-alpine`), BullMQ `6.7.16`, Prisma ORM `7.9.1` (`@prisma/adapter-pg`)
- **Validation & Testing**: Zod `4`, Vitest `5.1`, Supertest
- **Application Scaffolds**: NestJS `12.3.2` (`apps/api`), Next.js `16.4.5` + React `19.3.1` (`apps/web`)
- **CI/CD**: GitHub Actions ([`.github/workflows/ci.yml`](./.github/workflows/ci.yml)) with PostgreSQL 17 and Redis 7.4 service containers

## Verification & Quality Gates

```bash
# Offline workspace gates (zero DB or Redis required)
pnpm run format:check
pnpm run lint:root
pnpm run lint
pnpm run typecheck
pnpm run build
pnpm run test

# Live integration suites (requires explicit FLOWFORGE_TEST_DATABASE_URL targeting flowforge_test;
# @flowforge/worker also requires explicit FLOWFORGE_TEST_REDIS_URL=redis://127.0.0.1:6379/1)
pnpm --filter @flowforge/database test:integration
pnpm --filter @flowforge/worker test:integration
pnpm --filter @flowforge/api test:integration
```

### Worker-Only Gemini LLM Setup & Opt-In Live E2E (Phase 3D-B)

Obtain a Gemini API key from Google AI Studio (`https://aistudio.google.com/apikey`) and configure it **only in the worker environment** (never in `apps/web`, `apps/api`, PostgreSQL, workflow definitions, or Git). Deterministic workflows run without these variables; to enable `LLM` nodes, set **both** `GEMINI_API_KEY` and `GEMINI_MODEL` (plus optional `LLM_REQUEST_TIMEOUT_MS`, default `30000`, bounds `1000..300000`).

```powershell
$env:FLOWFORGE_LIVE_LLM="1"
$env:GEMINI_API_KEY="<your-local-gemini-api-key>"
$env:GEMINI_MODEL="<supported-gemini-model>"
$env:FLOWFORGE_TEST_DATABASE_URL="postgresql://postgres:flowforge_disposable_local_dev_only@127.0.0.1:5432/flowforge_test?schema=public"
$env:FLOWFORGE_TEST_REDIS_URL="redis://127.0.0.1:6379/1"
pnpm run build
pnpm --filter @flowforge/worker test:live-llm
```

- **Token Usage & Privacy**: Only `output_text`, interaction ID, status, and returned `usage` token counts (`total_input_tokens`, `total_output_tokens`, `total_tokens`) are persisted — never thought traces, API keys, or duplicated raw prompts. Unavailable usage fields are omitted rather than fabricated.
- **Ambiguous Outcome & Cost Safety**: `LlmInvocation` records `REQUEST_STARTED` before sending the HTTP request. If a worker crashes after persisting `RESPONSE_STORED`, recovery reuses the stored result without calling Gemini again. If a crash, timeout (`408`/`504`/local), disconnect, or abort leaves the invocation in `REQUEST_STARTED` (including a conservative false-unknown window between DB write and HTTP transmission), automatic replay is disabled and the execution fails with `LLM_OUTCOME_UNKNOWN`. A local `AbortSignal` does not guarantee Google stopped server-side processing. Start a new execution to make an intentional fresh model call.
- **Limitations**: Single-request stateless text generation only (no streaming, tool/function calling, grounding, code execution, MCP tools, or multi-turn agent loops).

### Document Ingestion & Opt-In Live RAG E2E (Phase 3E-A)

Configure a shared absolute directory outside the repository via `FLOWFORGE_STORAGE_ROOT` on both `@flowforge/api` and `@flowforge/worker` (optional limits: `DOCUMENT_MAX_BYTES` default `10 MiB`, `DOCUMENT_MAX_PDF_PAGES` default `200`). Embedding credentials (`GEMINI_API_KEY`, `GEMINI_MODEL`, optional `GEMINI_EMBEDDING_MODEL=gemini-embedding-2`, `GEMINI_EMBEDDING_DIMENSIONS=768`) stay worker-only.

```powershell
$env:FLOWFORGE_LIVE_RAG="1"
$env:GEMINI_API_KEY="<your-local-rotated-gemini-api-key>"
$env:GEMINI_MODEL="<supported-gemini-model>"
$env:FLOWFORGE_TEST_DATABASE_URL="postgresql://postgres:flowforge_disposable_local_dev_only@127.0.0.1:5432/flowforge_test?schema=public"
$env:FLOWFORGE_TEST_REDIS_URL="redis://127.0.0.1:6379/1"
pnpm run build
pnpm --filter @flowforge/worker test:live-rag
```

- **Known Limits**: Text-based PDF/TXT/MD only (scanned PDFs fail with `OCR_NOT_SUPPORTED`). Exact cosine scan (`<=>`) avoids cross-tenant small-dataset HNSW filter under-recall; changing model or dimensions requires re-embedding all documents. Retryable provider errors (`429`, `5xx`, timeout) release the document lease for bounded BullMQ retry (`attempts: 3`, exponential backoff). Local filesystem storage is single-host until an S3-compatible `DocumentStorage` adapter is added.

For full per-suite methodology and CI pipeline steps, see [ARCHITECTURE.md](./ARCHITECTURE.md) and [`.github/workflows/ci.yml`](./.github/workflows/ci.yml).

## Project Documentation

- [Product Requirements Document (`PRD.md`)](./PRD.md) — product goals, user journeys, and node specifications.
- [System Architecture (`ARCHITECTURE.md`)](./ARCHITECTURE.md) — implemented baseline, target DAG/BullMQ architecture, data model, and reliability guarantees.
- [Technical Decisions (`TECHNICAL_DECISIONS.md`)](./TECHNICAL_DECISIONS.md) & [ADRs (`docs/adr/`)](./docs/adr) — immutable versioning ([ADR-0003](./docs/adr/0003-dag-workflows-and-immutable-versions.md)), reliability/outbox ([ADR-0004](./docs/adr/0004-at-least-once-processing-and-reliability.md)), and monorepo/worker boundaries ([ADR-0001](./docs/adr/0001-monorepo-and-application-boundaries.md), [ADR-0002](./docs/adr/0002-asynchronous-api-worker-separation.md)).
- [Development Plan (`DEVELOPMENT_PLAN.md`)](./DEVELOPMENT_PLAN.md) — phased milestone breakdown and remaining Phase 3B+ / Phase 4 work.
- [Engineering Progress Log (`DEVELOPMENT_LOG.md`)](./DEVELOPMENT_LOG.md) & [Changelog (`CHANGELOG.md`)](./CHANGELOG.md) — complete per-milestone implementation history, test baselines, and release notes.
