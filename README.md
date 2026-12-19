# FlowForge AI

Multi-tenant workflow automation platform built in TypeScript, combining strict Zod graph contracts, static DAG publish-readiness verification, transactional PostgreSQL 17 persistence, and a deterministic worker runtime.

## What Works Today (Phase 3A + Phase 3B-A + Phase 3B-B + Phase 3C)

- **Functional Web Console & Visual Editor (`@flowforge/web`, Phase 3C)**: Next.js 16 + React 19 application on port `3000` integrated with `@flowforge/api`, `@flowforge/contracts`, and `@flowforge/workflow-core`:
  - **Authentication & Sessions**: Registration (`/register`), login (`/login`), and sign-out backed by short-lived in-memory access JWTs + `HttpOnly` refresh cookies (`credentials: 'include'`), single-flight concurrent `/auth/refresh` deduplication on page reload/`401` retry, protected `/app/*` routes, and safe internal redirect normalization.
  - **Workspaces & Overview**: Tenant workspace discovery/switching (`OWNER`/`ADMIN`/`MEMBER` role badges, active selection scoped cleanly) and workspace creation (`/app/workspaces`), plus live Overview dashboard metrics and recent activity (`/app`).
  - **Workflows, Visual Draft Canvas & Immutable Snapshots**: Workflow creation (starter `INPUT -> TRANSFORM -> OUTPUT` pipeline, empty graph, or uninitialized SQL `NULL` draft) (`/app/workflows`), modular interactive SVG+HTML workflow editor (`/app/workflows/:workflowId`) supporting adding/moving/removing/connecting `INPUT`, declarative `TRANSFORM` (`json_pick`, `json_set`, `template_string`, `math_op`), and `OUTPUT` nodes with live `WorkflowGraphSchema` + `validateWorkflowPublishReadiness` diagnostics, explicit `Clear Draft` (`null`), draft saving (`PATCH`), role-gated read-only `MEMBER` enforcement, transactional publishing (`201 created` vs `200 reused_latest`), and read-only version snapshot inspection (`/app/workflows/:workflowId/versions/:versionId`).
  - **Execution Initiation & Event Timeline**: Mandatory client `Idempotency-Key` request launcher (with automatic key rotation on input/version changes and `409` conflict reporting) returning `HTTP 202`, workspace/workflow execution filtering and pagination (`/app/executions`), and detail + sequence-ordered `ExecutionEvent` timeline views (`/app/executions/:executionId`) displaying explicit `PENDING` awaiting-outbox-dispatch notices rather than simulated completion.

- **Authentication & Sessions (`@flowforge/api`, Phase 3B-A)**: Email/password registration (`POST /api/v1/auth/register`) with Argon2id hashing, credential verification (`POST /api/v1/auth/login`), short-lived `HS256` JWT access tokens, HttpOnly opaque refresh cookies (`Path=/api/v1/auth`) backed by PostgreSQL `AuthSession` rotation and reuse-triggered family revocation (`POST /api/v1/auth/refresh`, `POST /api/v1/auth/logout`), Origin/Referer validation with non-wildcard CORS, process-local in-memory rate limiting, and `GET /api/v1/auth/me` via `JwtAuthGuard` + `@CurrentActor()`.
- **Functional Backend APIs (`@flowforge/api`, Phase 3B-B)**: Bearer-authenticated, workspace-scoped REST endpoints using `@flowforge/database` repositories:
  - Workspaces: `POST /api/v1/workspaces`, `GET /api/v1/workspaces`, `GET /api/v1/workspaces/:workspaceId`
  - Workflows & Immutable Versions: `POST /api/v1/workspaces/:workspaceId/workflows`, `GET /api/v1/workspaces/:workspaceId/workflows`, `GET /api/v1/workspaces/:workspaceId/workflows/:workflowId`, `PATCH /api/v1/workspaces/:workspaceId/workflows/:workflowId`, `POST /api/v1/workspaces/:workspaceId/workflows/:workflowId/publish`, `GET /api/v1/workspaces/:workspaceId/workflows/:workflowId/versions`, `GET /api/v1/workspaces/:workspaceId/workflows/:workflowId/versions/:versionId`
  - Execution Initiation & History: `POST /api/v1/workspaces/:workspaceId/workflows/:workflowId/executions` (`Idempotency-Key` header required, returns HTTP `202` with `PENDING` `Execution` + transactional `OutboxEvent` awaiting future async worker dispatch), `GET /api/v1/workspaces/:workspaceId/workflows/:workflowId/executions`, `GET /api/v1/workspaces/:workspaceId/executions`, `GET /api/v1/workspaces/:workspaceId/executions/:executionId`, `GET /api/v1/workspaces/:workspaceId/executions/:executionId/events`
  - Role matrix (`WORKSPACE_PERMISSION_MATRIX`): `OWNER` and `ADMIN` can mutate drafts, publish versions, and start executions (`execution:start`); `MEMBER` is read-only (`workspace:read`, `workflow:list`, `workflow:read`, `execution:read`). Non-members and missing workspace IDs fail closed with HTTP `403`.
- **Tenant-Safe Persistence & Publishing (`@flowforge/database`)**: Workspace creation & isolation, role-gated draft CRUD (`OWNER`/`ADMIN`/`MEMBER`), immutable `WorkflowVersion` snapshots, atomic `Execution` + `OutboxEvent` creation, leased outbox claiming, `ExecutionLifecycle` transitions, per-node checkpoints, and `ApprovalRequest` audit persistence.
- **Deterministic Linear Runtime (`@flowforge/worker/runtime`, Phase 3A)**: Preflights pinned `WorkflowVersion.definition` before `PENDING -> RUNNING` admission, enforces atomic single-winner execution admission, evaluates `INPUT` fields/defaults, declarative `TRANSFORM` rules (`json_pick`, `json_set`, `template_string`, `math_op`), and `OUTPUT` payload mappings, persists `NodeExecution` checkpoints and sequential `ExecutionEvent` history, and writes computed `Execution.output`.
- **Deferred to Phase 3D+ & Phase 4**: Asynchronous outbox relay / BullMQ+Redis dispatch (API execution creation leaves `Execution` and `OutboxEvent` in `PENDING`), workspace member invitations, SSE live streaming, password reset emails, email verification, OAuth/SSO, MFA, general DAG branching/parallelism (`CONDITION`), join synchronization, durable `RUNNING` worker leases, LLM/MCP node execution, approval HTTP endpoints / pause-resume (`WAITING_FOR_APPROVAL`), and full React Flow (`@xyflow/react`) 7-node visual canvas + live approval decision UI.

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
        WRK["@flowforge/worker<br/>DeterministicWorkflowRunner & Demo CLI"]
        WEB["@flowforge/web<br/>Next.js 16 Functional Console"]
    end

    PG[("PostgreSQL 17<br/>flowforge_dev / flowforge_test")]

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
```

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the full system model, target BullMQ/Redis runtime architecture, state machines, and repository security boundaries.

## Quickstart & Local Workflow Demo

### Prerequisites

- **Node.js** `26.x` and **pnpm** `12.x` (`corepack enable`)
- **Docker** (PostgreSQL 17 container)

### 1. Install & Start Local PostgreSQL 17

```bash
pnpm install --frozen-lockfile
docker compose up -d
```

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

### 4. Start the FlowForge Web Console Locally

Configure the web API base URL (see [`apps/web/.env.example`](./apps/web/.env.example)) and run `@flowforge/web` on `http://localhost:3000` alongside `@flowforge/api` on `http://localhost:4000` (with `AUTH_TRUSTED_ORIGINS=http://localhost:3000`):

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
- **Editor & Execution Boundaries**: Phase 3C's visual canvas supports creating, connecting, and editing `INPUT`, declarative `TRANSFORM`, and `OUTPUT` nodes (other node kinds are preserved read-only on canvas). Initiating an execution submits `Idempotency-Key` and displays the honest `PENDING` awaiting-outbox-dispatch state until a background relay/worker is introduced.

## Technologies Used

- **Language & Runtime**: TypeScript `6.0.3` (strict mode, NodeNext ESM), Node.js `26.x`
- **Monorepo & Build**: pnpm `12.16.1` workspaces, Turborepo `2.11.10`, ESLint `10`, Prettier `3.9`
- **Database & ORM**: PostgreSQL `17` (`postgres:17-alpine`), Prisma ORM `7.9.1` (`@prisma/adapter-pg`)
- **Validation & Testing**: Zod `4`, Vitest `5.1`, Supertest
- **Application Scaffolds**: NestJS `12.3.2` (`apps/api`), Next.js `16.4.5` + React `19.3.1` (`apps/web`)
- **CI/CD**: GitHub Actions ([`.github/workflows/ci.yml`](./.github/workflows/ci.yml)) with PostgreSQL 17 service container

## Verification & Quality Gates

```bash
# Offline workspace gates (zero DB required)
pnpm run format:check
pnpm run lint:root
pnpm run lint
pnpm run typecheck
pnpm run build
pnpm run test

# Live PostgreSQL 17 integration suites (requires explicit FLOWFORGE_TEST_DATABASE_URL targeting flowforge_test)
pnpm --filter @flowforge/database test:integration
pnpm --filter @flowforge/worker test:integration
pnpm --filter @flowforge/api test:integration
```

For full per-suite methodology and CI pipeline steps, see [ARCHITECTURE.md](./ARCHITECTURE.md) and [`.github/workflows/ci.yml`](./.github/workflows/ci.yml).

## Project Documentation

- [Product Requirements Document (`PRD.md`)](./PRD.md) — product goals, user journeys, and node specifications.
- [System Architecture (`ARCHITECTURE.md`)](./ARCHITECTURE.md) — implemented baseline, target DAG/BullMQ architecture, data model, and reliability guarantees.
- [Technical Decisions (`TECHNICAL_DECISIONS.md`)](./TECHNICAL_DECISIONS.md) & [ADRs (`docs/adr/`)](./docs/adr) — immutable versioning ([ADR-0003](./docs/adr/0003-dag-workflows-and-immutable-versions.md)), reliability/outbox ([ADR-0004](./docs/adr/0004-at-least-once-processing-and-reliability.md)), and monorepo/worker boundaries ([ADR-0001](./docs/adr/0001-monorepo-and-application-boundaries.md), [ADR-0002](./docs/adr/0002-asynchronous-api-worker-separation.md)).
- [Development Plan (`DEVELOPMENT_PLAN.md`)](./DEVELOPMENT_PLAN.md) — phased milestone breakdown and remaining Phase 3B+ / Phase 4 work.
- [Engineering Progress Log (`DEVELOPMENT_LOG.md`)](./DEVELOPMENT_LOG.md) & [Changelog (`CHANGELOG.md`)](./CHANGELOG.md) — complete per-milestone implementation history, test baselines, and release notes.
