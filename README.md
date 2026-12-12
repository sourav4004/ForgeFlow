# FlowForge AI

Multi-tenant workflow automation platform built in TypeScript, combining strict Zod graph contracts, static DAG publish-readiness verification, transactional PostgreSQL 17 persistence, and a deterministic worker runtime.

## What Works Today (Phase 3A + Phase 3B-A)

- **Authentication & Sessions (`@flowforge/api`, Phase 3B-A)**: Email/password registration (`POST /api/v1/auth/register`) with Argon2id hashing, credential verification (`POST /api/v1/auth/login`), short-lived `HS256` JWT access tokens, HttpOnly opaque refresh cookies (`Path=/api/v1/auth`) backed by PostgreSQL `AuthSession` rotation and reuse-triggered family revocation (`POST /api/v1/auth/refresh`, `POST /api/v1/auth/logout`), Origin/Referer validation with non-wildcard CORS, process-local in-memory rate limiting, and `GET /api/v1/auth/me` via `JwtAuthGuard` + `@CurrentActor()`.
- **Tenant-Safe Persistence & Publishing (`@flowforge/database`)**: Workspace isolation, role-gated draft CRUD (`OWNER`/`ADMIN`/`MEMBER`), immutable `WorkflowVersion` snapshots, atomic `Execution` + `OutboxEvent` creation, leased outbox claiming, `ExecutionLifecycle` transitions, per-node checkpoints, and `ApprovalRequest` audit persistence.
- **Deterministic Linear Runtime (`@flowforge/worker/runtime`, Phase 3A)**: Preflights pinned `WorkflowVersion.definition` before `PENDING -> RUNNING` admission, enforces atomic single-winner execution admission, evaluates `INPUT` fields/defaults, declarative `TRANSFORM` rules (`json_pick`, `json_set`, `template_string`, `math_op`), and `OUTPUT` payload mappings, persists `NodeExecution` checkpoints and sequential `ExecutionEvent` history, and writes computed `Execution.output`.
- **Deferred to Phase 3B-B+ & Phase 4**: Workspace/workflow/execution HTTP controllers, password reset emails, email verification, OAuth/SSO, MFA, general DAG branching/parallelism (`CONDITION`), join synchronization, BullMQ/Redis dispatch, durable `RUNNING` worker leases, LLM/MCP node execution, and approval pause/resume (`WAITING_FOR_APPROVAL`).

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
        API["@flowforge/api<br/>NestJS 12 (Health & Auth API)"]
        WRK["@flowforge/worker<br/>DeterministicWorkflowRunner & Demo CLI"]
        WEB["@flowforge/web<br/>Next.js 16 Scaffold"]
    end

    PG[("PostgreSQL 17<br/>flowforge_dev / flowforge_test")]

    D --> API
    D --> WRK
    C --> WRK
    W --> WRK
    C --> API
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

Once running on `http://localhost:4000/api/v1`, endpoints include `GET /api/v1/health`, `POST /api/v1/auth/register`, `POST /api/v1/auth/login`, `POST /api/v1/auth/refresh`, `POST /api/v1/auth/logout`, and `GET /api/v1/auth/me`. Stateless JWT access tokens remain valid until their short configured expiration even after logout revokes the refresh session.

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
