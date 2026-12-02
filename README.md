# FlowForge AI

FlowForge AI is a visual, durable AI workflow orchestration platform designed to build, validate, version, and execute asynchronous directed acyclic graph (DAG) workflows with deterministic logic, AI reasoning nodes, and Model Context Protocol (MCP) integrations.

## Project Status

The repository has completed foundational setup, core application scaffolding, shared contracts, and automated testing infrastructure (Phase 1, Milestones 1A through 1E-C), and is actively executing Phase 2 Domain & Persistence Foundation:

- pnpm monorepo workspaces and Turborepo task pipeline.
- Shared strict TypeScript configuration (`tsconfig.base.json`).
- ESLint flat configuration (`eslint.config.mjs`) with TypeScript, Next.js, React Hooks, and Prettier integration.
- Unified code formatting via Prettier (`.prettierrc.json`, `.prettierignore`).
- Next.js frontend application (`@flowforge/web`) on port 3000.
- NestJS backend API application (`@flowforge/api`) on port 4000 with health endpoint (`GET /api/v1/health`).
- Standalone background worker application (`@flowforge/worker`) foundation for future asynchronous workflow processing (BullMQ and Redis integrations will be added in subsequent milestones).
- Shared contracts package (`@flowforge/contracts`) defining framework-independent DTOs, public API interfaces, and Zod 4 runtime schemas.
- Basic workflow graph contracts (`WorkflowNodeTypeSchema`, `WorkflowNodeSchema`, `WorkflowEdgeSchema`, `WorkflowGraphSchema`, `WorkflowIdentifierSchema`) with exact identifier preservation and structural validation.
- Node-specific configuration schemas for all 7 approved V1 node kinds (`INPUT`, `TRANSFORM`, `CONDITION`, `LLM`, `MCP_TOOL`, `APPROVAL`, `OUTPUT`).
- Typed workflow node composition and discriminated union (`ConfiguredWorkflowNodeSchema`, `ConfiguredWorkflowNode`) uniting all seven fully configured node variants with strict schema validation, type narrowing, JSON serializability consistency, and complete preservation of draft compatibility.
- Workflow-level node configuration validation and editor-ready diagnostics (`validateNodeConfig`, `validateWorkflowNodeConfigs`, `formatValidationPath`) collecting all configuration issues across draft graphs without short-circuiting, preserving exact node IDs, indices, and structured error paths.
- Standalone workflow graph analysis package (`@flowforge/workflow-core`) implementing staged integrity validation (ID uniqueness, edge endpoints, directed cycle detection via Kahn's algorithm) and deterministic topological ordering with $O((V + E) \log V)$ lexicographic tie-breaking.
- Automated testing infrastructure across API (Vitest + Supertest + SWC metadata), worker (compiled process smoke testing), shared contracts (Vitest runtime schema suites + compile-time type constraints), and workflow-core (Vitest DAG analysis suite).

## Repository Structure

```text
flowforge-ai/
├── apps/
│   ├── api/            # NestJS backend application (@flowforge/api, port 4000)
│   ├── web/            # Next.js frontend application (@flowforge/web, port 3000)
│   └── worker/         # Background worker process foundation (@flowforge/worker)
├── packages/           # Shared libraries and domain packages
│   ├── contracts/      # Shared contracts, DTOs & schemas (@flowforge/contracts)
│   ├── database/       # PostgreSQL/Prisma domain schema & client (@flowforge/database)
│   └── workflow-core/  # Pure workflow graph analysis & DAG engine (@flowforge/workflow-core)
├── docs/               # Architecture documents and ADRs
│   └── adr/            # Architecture Decision Records
├── tests/              # Multi-package test suites
│   ├── integration/    # Integration test suites
│   ├── e2e/            # End-to-end test suites
│   └── load/           # Load and performance test suites
├── infra/              # Infrastructure definitions and deployment configurations
├── .github/            # GitHub configurations and workflow automations
│   └── workflows/
├── eslint.config.mjs   # Root ESLint flat configuration
├── package.json        # Monorepo root configuration and workspace scripts
├── pnpm-lock.yaml      # Pinned dependency lockfile (pnpm v12)
├── pnpm-workspace.yaml # pnpm workspace definitions
├── tsconfig.base.json  # Base compiler options for future apps and packages
├── turbo.json          # Turborepo task pipeline configuration
├── .editorconfig       # Multi-editor code formatting standards
├── .gitignore          # Git exclusion rules
├── .nvmrc              # Node.js runtime version pin (26.x)
├── .prettierignore     # Prettier exclusion rules
└── .prettierrc.json    # Prettier formatting configuration
```

## Prerequisites

- **Node.js**: `26.x` LTS (see `.nvmrc`)
- **pnpm**: `12.16.1`
- **Git**: `2.x`

## Root Quality Scripts

- `pnpm run lint:root`: Runs ESLint across root configuration and repository files.
- `pnpm run format`: Formats repository files using Prettier.
- `pnpm run format:check`: Validates formatting without modifying files.
- `pnpm run build`: Executes Turborepo build pipeline across workspace packages.
- `pnpm run typecheck`: Executes Turborepo typecheck pipeline across workspace packages.
- `pnpm run lint`: Executes Turborepo lint pipeline across workspace packages.
- `pnpm run test`: Executes Turborepo test pipeline across workspace packages.

## Worker Application

The `@flowforge/worker` package provides the standalone background execution runtime:

- **Build**: `pnpm --filter @flowforge/worker build`
- **Development**: `pnpm --filter @flowforge/worker dev` (native watch mode on Node.js 26)
- **Test**: `pnpm --filter @flowforge/worker test` (builds and executes automated process smoke testing with Vitest)
- **Production Startup Smoke Check**: `pnpm --filter @flowforge/worker start` (executes compiled `dist/main.js` and exits with code 0)

_Note_: The worker is currently in its foundation scaffold. BullMQ queues, Redis connections, and workflow task processors will be introduced in subsequent milestones.

## Shared Contracts Package

The `@flowforge/contracts` package provides framework-agnostic TypeScript contracts, data transfer objects (DTOs), and Zod runtime schemas shared across applications and packages:

- **Health Probe Contracts**: Framework-independent DTOs (`HealthResponse`).
- **Workflow Graph Schemas**: Zod runtime schemas and inferred TypeScript types (`WorkflowNodeTypeSchema`, `WorkflowNodeSchema`, `WorkflowEdgeSchema`, `WorkflowGraphSchema`, `WorkflowIdentifierSchema`) supporting both Node.js and browser environments.
  - _Structural Boundary_: Contracts perform strict structural validation of node types, exact identifiers, finite coordinates, and JSON-serializable configs. Graph-semantic validation (cycle detection, duplicate IDs, reachability, publishability) is decoupled and enforced by the graph engine in Phase 2.
- **Value Binding Primitives**: Reusable, discriminated data contracts for literal JSON values and explicit runtime references:
  - `LiteralBindingSchema` & `LiteralBinding`: Wraps arbitrary JSON-compatible values with strict rejection of undefined, functions, symbols, and non-JSON data.
  - `InputValueReferenceSchema` & `NodeOutputValueReferenceSchema`: Structured references targeting workflow trigger input fields or upstream node outputs with explicit path segment arrays (up to 16 segments, max 128 chars/segment). Completely avoids ambiguous dotted string notation, cleanly supporting dots and spaces in identifiers.
  - `ValueBindingSchema` & `ValueBinding`: Discriminated union on `type` (`'literal' | 'reference'`) providing compile-time type narrowing.
- **Node-Specific Configuration Schemas**: Standalone, strictly validated configuration schemas for workflow nodes:
  - `InputFieldTypeSchema`, `InputFieldDefinitionSchema`, `InputNodeConfigSchema` (Milestone 2A-B1a): Strictly typed input field definitions (`string`, `number`, `boolean`, `json`) with cross-field default-value type validation, zero-field INPUT support for parameterless triggers, and strict draft compatibility (`WorkflowNodeSchema` allows empty `{ config: {} }` during canvas drafting, while `InputNodeConfigSchema` validates typed input declarations).
  - `OutputNodeConfigSchema` (Milestone 2A-B1b): Strict output payload mapping contract binding output field identifiers (`WorkflowIdentifierSchema`) to structured `ValueBinding` definitions (1 to 50 fields). Terminal node status is decoupled and enforced by graph topology.
  - `TransformNodeConfigSchema` (Milestone 2A-B1c): Declarative transformation contract with 4 approved V1 operations via a discriminated union (`json_pick`, `json_set`, `template_string`, `math_op`). Enforces unique target keys (1 to 50 rules), explicit structured references, bounded static template text segments (max 5000 chars total), finite numeric arithmetic safeguards, and configuration-time division-by-zero rejection with zero arbitrary code execution.
  - `ConditionNodeConfigSchema` & `ConditionOutcomeSchema` (Milestone 2A-B2a): Condition predicate schemas supporting binary operators (`equals`, `not_equals`, `greater_than`, `less_than`, `greater_than_or_equal`, `less_than_or_equal`, `contains`, `not_contains`) requiring `left` and `right` value bindings, and unary operators (`is_empty`, `is_not_empty`, `is_null`, `is_not_null`) requiring only `left`. Explicit branch routing metadata (`conditionOutcome?: 'TRUE' | 'FALSE'`) is decoupled from node configuration and hosted on `WorkflowEdgeSchema` (strictly rejecting explicit `undefined`).
  - `LlmNodeConfigSchema` & `LlmPromptBindingSchema` (Milestone 2A-B2b): Provider-agnostic LLM configuration contract with required provider (1–50 chars), model (1–100 chars), and prompt binding (`LlmPromptLiteralBindingSchema` requiring non-empty string up to 10,000 chars or structured `ReferenceBindingSchema`). Includes optional generation parameters: `systemInstruction` (up to 5,000 chars), `temperature` (bounded 0–2), `maxTokens` (integer 1–16,384), and `responseFormat` (`'text' | 'json'`). Strictly rejects unknown properties (e.g. `apiKey`) and explicit `undefined`.
  - `McpToolNodeConfigSchema` (Milestone 2A-B2c): Framework-independent MCP tool configuration contract binding an opaque workspace integration reference (`WorkflowIdentifierSchema`, 1–128 chars) and external tool name (1–128 chars) to optional argument bindings (`Record<string, ValueBinding>`, max 50 entries, preserving punctuation in parameter names) and an optional execution timeout (`timeoutMs`, integer 500–300,000 ms). Strictly rejects unknown properties (e.g. `apiKey`, `serverUrl`), self-authorization bypasses, and explicit `undefined`.
  - `ApprovalNodeConfigSchema` (Milestone 2A-B2d): Human approval gate configuration contract requiring title (1–120 chars), explicit role policy (`roles: ApproverRole[]`, 1–3 unique entries from `'OWNER' | 'ADMIN' | 'MEMBER'`), execution timeout (`timeoutMinutes`, integer 1–10,080 minutes / 7 days), and timeout action (`'REJECT' | 'EXPIRE'`), with optional description (up to 1,000 chars). Strictly rejects self-authorization bypasses, runtime state fields, and explicit `undefined`.
- **Build**: `pnpm --filter @flowforge/contracts build` (outputs compiled ESM modules and declaration `.d.ts` files to `dist/`)
- **Typecheck**: `pnpm --filter @flowforge/contracts typecheck`
- **Test**: `pnpm --filter @flowforge/contracts test` (compiles declarations, runs compile-time type tests, and executes Vitest runtime schema tests)
- **Lint**: `pnpm --filter @flowforge/contracts lint`

## Database Package

The `@flowforge/database` package provides the PostgreSQL domain schema and typed client factory using Prisma 7 and `@prisma/adapter-pg`:

- **Prisma 7 Architecture**: Configured with a provider-only datasource in `prisma/schema.prisma` (`datasource db { provider = "postgresql" }`) and dynamic database URL resolution in `prisma.config.ts` via `import { defineConfig } from 'prisma/config'`. This allows offline validation and client generation even when `DATABASE_URL` is completely unset.
- **Client Generation**: Uses `provider = "prisma-client"` with output to `./src/generated/client` and compiles to NodeNext ESM with rewritten `.js` import paths.
- **Client Factory**: `createPrismaClient(options)` initializes a type-safe `PrismaClient` using `@prisma/adapter-pg` against `options.connectionString` or `process.env.DATABASE_URL`. Importing the package or factory does not establish an eager connection, ensuring zero network overhead until `$connect()` or an operational query executes.
- **Domain Models (10)**:
  - `User`: System users with unique email, workspace memberships, authored workflows, and approval assignments.
  - `Workspace`: Multi-tenant workspace boundaries with unique slug and cascading member/workflow/execution relationships.
  - `WorkspaceMember`: Membership join model associating users to workspaces with role assignments (`OWNER`, `ADMIN`, `MEMBER`) and unique `[workspaceId, userId]` constraints.
  - `Workflow`: High-level workflow entity scoped to workspaces with mutable `draftGraph Json?`, foreign keys to creator (`onDelete: Restrict`) and workspace (`onDelete: Restrict`), versions relation, and executions relation.
  - `WorkflowVersion`: Immutable published workflow snapshot with `versionNumber`, full JSON workflow graph definition (`definition`), unique `[workflowId, versionNumber]` constraint, foreign key to workflow (`onDelete: Restrict`), and executions relation.
  - `Execution`: Workflow execution instances tracking execution status, input/output/error JSON payloads, execution timestamps, and conservative referential integrity (`onDelete: Restrict` on `Workspace`, `Workflow`, and `WorkflowVersion` to prevent deletion of parent entities while executions exist).
  - `NodeExecution`: Granular node-level execution tracking with node type, execution state, attempt counter (`attempt Int @default(1)`), input/output/error payloads, and unique `[executionId, nodeId]` constraint.
  - `ExecutionEvent`: Append-only event audit log for executions tracking event types, structured JSON payloads, and strictly unique sequence numbers (`@@unique([executionId, sequence])`).
  - `ApprovalRequest`: Human-in-the-loop approval gate state with assigned approvers, actioned users (`onDelete: SetNull`), review status, and action payloads.
  - `OutboxEvent`: Transactional outbox event store for reliable at-least-once asynchronous event publishing with status tracking, retry counts, error tracking, and unique idempotency keys (`idempotencyKey String? @unique`).
- **Enums (5)**: `WorkspaceRole`, `ExecutionStatus`, `NodeExecutionStatus`, `ApprovalStatus`, `OutboxStatus`.
- **Scripts**:
  - `db:validate`: `pnpm --filter @flowforge/database db:validate` (validates schema definition offline)
  - `db:generate`: `pnpm --filter @flowforge/database db:generate` (generates Prisma 7 client into `src/generated/client`)
  - `db:migrate:dev`: `pnpm --filter @flowforge/database db:migrate:dev` (creates and applies Prisma migrations to development database)
  - `db:migrate:deploy`: `pnpm --filter @flowforge/database db:migrate:deploy` (deploys pending Prisma migrations to target database)
  - `db:migrate:status`: `pnpm --filter @flowforge/database db:migrate:status` (checks migration status against target database)
  - `build`: `pnpm --filter @flowforge/database build` (generates client and compiles TypeScript declarations to `dist/`)
  - `test`: `pnpm --filter @flowforge/database test` (builds client, typechecks tests, and executes offline Vitest unit suite)
  - `test:integration`: `pnpm --filter @flowforge/database test:integration` (executes live PostgreSQL constraint and relationship tests against disposable test database)
  - `typecheck`: `pnpm --filter @flowforge/database typecheck`
  - `lint`: `pnpm --filter @flowforge/database lint`

### Local Database Infrastructure & Migrations

For local development and testing, a root Docker Compose environment is provided:

- **Start PostgreSQL**: `docker compose up -d postgres` starts `postgres:17-alpine` bound strictly to loopback `127.0.0.1:5432:5432` with named volume `flowforge_postgres_data`.
- **Inspect Service Identity**:
  - `docker compose ps`: View container status and health (`healthy`).
  - `docker compose port postgres 5432`: Confirm port mapping to `127.0.0.1:5432`.
  - Identity verification query: `SELECT current_database(), current_user, version(), inet_server_port();`.
- **Stop Service Safely**: `docker compose down` stops the container while safely preserving persistent volumes. (Avoid `-v` / `--volumes` unless intentional database destruction is desired).
- **Database Provisioning**: `infra/docker/init-databases.sh` automatically provisions two isolated databases:
  - `flowforge_dev`: Dedicated local development database.
  - `flowforge_test`: Disposable integration-testing database.
- **Initial Migration**: `prisma/migrations/20261110151711_init/migration.sql` creates all 10 domain tables, 5 native PostgreSQL enums, composite unique constraints, indexes, and referential foreign keys.
- **Migration Status Check**: `pnpm --filter @flowforge/database db:migrate:status` safely checks migration state without applying changes.
- **Referential Retention Model**:
  - `onDelete: Restrict`: Guarded parent relationships prevent cascade destruction of critical data. Deleting a `Workflow` with `WorkflowVersion`s or `Execution`s is rejected; deleting a `WorkflowVersion` with `Execution`s is rejected; deleting a `Workspace` with `Workflow`s or `Execution`s is rejected; deleting a `User` who created a `Workflow` is rejected.
  - `onDelete: Cascade`: Execution runtime child records (`NodeExecution`, `ExecutionEvent`, `ApprovalRequest`) cascade on deletion of their parent `Execution`.
  - `onDelete: SetNull`: Reviewer/approver user audit references (`assignedToUserId`, `actionedByUserId`) on `ApprovalRequest` are preserved when a user account is deleted, nullifying the user foreign key without destroying the audit record.
- **Strict Integration-Test Safety Guard**:
  - Live integration tests require `FLOWFORGE_TEST_DATABASE_URL` and strictly reject falling back to `DATABASE_URL`.
  - URL validation (`assertTestDatabaseUrl`) requires exact database name `flowforge_test` (substring matching strictly forbidden), approved local or CI hostnames (`localhost`, `127.0.0.1`, `postgres`), and explicit authorized port (5432).
  - Runtime verification (`verifyLiveTestDatabaseIdentity`) verifies `current_database() === 'flowforge_test'` before any test write occurs.
- **Database Guarantees & Service-Layer Boundaries**:
  - Column identifiers are camelCase matching Prisma models (e.g. `workspaceId`, `createdById`), not snake_case (`@map` is not used).
  - Primary keys are PostgreSQL `TEXT` columns populated with UUID strings client-side by Prisma (`@default(uuid())`), not native PostgreSQL `UUID` column types.
  - Schema-level foreign keys prevent orphaned children, but cross-tenant workspace scoping (ensuring an execution references a workflow within the same workspace) remains an application repository/service obligation.
  - Future version number allocation must acquire a pessimistic row lock on the parent `Workflow` row (`SELECT id FROM "Workflow" WHERE id = $1 FOR UPDATE`) within a transaction before computing the next version number, as `SELECT MAX(...) ... FOR UPDATE` is rejected on aggregate functions by PostgreSQL.
- **Tenant-Safe Repository Layer (`WorkspaceRepository`, `WorkflowRepository`)**:
  - _Trusted Actor Boundary_: Repositories require an explicit `TrustedActorContext` (`{ actorUserId }`) or `WorkspaceScopedActorContext` (`{ actorUserId, workspaceId }`) supplied by an authenticated upstream layer. Client-supplied user IDs, workspace IDs, or workflow IDs are never treated as proof of identity or authorization.
  - _Authorization & Membership Matrix_: `WORKSPACE_PERMISSION_MATRIX` enforces role-based checks against actual PostgreSQL `WorkspaceMember` rows (`OWNER` / `ADMIN` / `MEMBER` may read accessible workspaces and workflows; only `OWNER` / `ADMIN` may create or update workflow drafts; deferred permissions fail closed). Unknown workspaces and unauthorized memberships both fail closed with identical `AccessDeniedError` responses.
  - _Scoped Reads & Writes_: `WorkspaceRepository` lists and retrieves only workspaces where the actor holds an authorized membership. `WorkflowRepository` scopes all reads and updates (`updateWorkflowMetadata`, `updateWorkflowDraftGraph`) strictly to `workspaceId`, using atomic conditional writes (`updateManyAndReturn` with workspace and active-membership predicates) rather than global ID updates.
  - _Draft Save Semantics_: `validateWorkflowDraftGraph` validates structurally against `@flowforge/contracts` `WorkflowGraphSchema` and accepts `null`, empty graphs (`{ nodes: [], edges: [] }`), disconnected graphs, and incomplete node configs without imposing Phase 2B publish-readiness or mutating `WorkflowVersion` / `Execution` / `OutboxEvent` rows.
  - _Pagination & Errors_: Bounded deterministic cursor pagination (`DEFAULT_PAGE_LIMIT = 20`, `MAX_PAGE_LIMIT = 100`, ordered by `[{ createdAt: 'asc' }, { id: 'asc' }]`) rejects cross-tenant cursors. Typed domain errors (`AccessDeniedError`, `ResourceNotFoundError`, `ValidationFailedError`, `ConflictError`) conceal SQL/credentials while preserving real infrastructure errors.
  - _Concurrency Note_: Draft writes use short PostgreSQL transactions under default `READ COMMITTED` isolation alongside conditional membership predicates on updates; instantaneous cross-session membership revocation requires stricter locking or higher isolation in future hardening.
  - _Live Integration Suite_: Cross-tenant isolation and repository constraints are verified in `packages/database/test/integration/tenant-repositories.spec.ts` (requires running Docker PostgreSQL 17 with `FLOWFORGE_TEST_DATABASE_URL`).
- **Transactional Workflow Publishing & Immutable Versions (`WorkflowPublicationRepository`)**:
  - _Entry Point & Read APIs_: `publishWorkflow(actor, workflowId)` publishes validated drafts into immutable `WorkflowVersion` snapshots. `listPublishedVersions`, `getPublishedVersion`, and `getLatestPublishedVersion` provide bounded, tenant-scoped read access (`workflow:read`) ordered newest first (`versionNumber DESC, id ASC`).
  - _Publish Permissions_: Activates `workflow:publish` in `WORKSPACE_PERMISSION_MATRIX` exclusively for `OWNER` and `ADMIN`; `MEMBER` and non-members fail closed with `AccessDeniedError`. `workflow:delete` and `workspace:members:manage` remain deferred.
  - _Locking & Concurrency Model_: `publishWorkflow` executes inside a single interactive Prisma transaction (`READ COMMITTED`), verifies active `workflow:publish` membership, acquires a workspace-scoped row lock (`SELECT "id" FROM "Workflow" WHERE "id" = $1 AND "workspaceId" = $2 FOR UPDATE`), reloads the committed `draftGraph`, runs Phase 2B `validateWorkflowPublishReadiness`, and allocates `latestVersionNumber + 1` (starting at `1`). Unrelated workflows are never locked.
  - _Validation Behavior_: SQL NULL drafts throw `WorkflowDraftMissingError`. Blocking Phase 2B issues (structural, integrity, semantics, entry/exit, node configuration, reference lineage) abort publication with `WorkflowPublishValidationError` preserving sanitized stage-tagged diagnostics (`blockingIssues`). Non-blocking Stage 5 path-coverage advisories (`checks_passed_with_advisories`) permit publication and return `advisories` plus `topologicalNodeIds`.
  - _Snapshot Immutability & Live Tests_: Persists canonically normalized detached `WorkflowGraph` objects (`canonicalizeWorkflowGraphSnapshot`). If the canonical draft matches the latest published version, repeats return `status: 'reused_latest'` without creating duplicate rows; subsequent draft edits increment `versionNumber`, and reverting to an older historical draft creates a new sequential version while leaving earlier versions unaltered. Note: Application code never updates or deletes `WorkflowVersion` rows; privileged SQL write prevention remains a future DB hardening step. Live tests in `packages/database/test/integration/workflow-publication.spec.ts`.
- **Execution Persistence & Atomic Transactional Outbox (`ExecutionRepository`, Milestone 2C-C3A)**:
  - _Permissions & Scope_: Activates `execution:start` (`OWNER` and `ADMIN`) and `execution:read` (`OWNER`, `ADMIN`, and `MEMBER`) in `WORKSPACE_PERMISSION_MATRIX`. `ExecutionRepository` verifies both active workspace membership and `WorkflowVersion -> Workflow -> Workspace` ownership before creating records; cross-tenant and mismatched hierarchy IDs fail with non-enumerating `ResourceNotFoundError`.
  - _Atomic Queued Creation_: `createExecutionRequest` creates a `PENDING` `Execution` row (`startedAt: null`, `completedAt: null`, `triggerType: 'MANUAL'`) and an immediately due `PENDING` `EXECUTION_REQUESTED` `OutboxEvent` (`retryCount: 0`, `nextRetryAt: execution.createdAt`) inside one PostgreSQL transaction. Webhook/cron/schedule triggers remain explicitly deferred.
  - _JSON Input Semantics & Bounds_: Omitted `input` maps to SQL `NULL` (`Prisma.DbNull`), explicit `null` maps to JSON `null` (`Prisma.JsonNull`), and structured JSON values are validated for plain-JSON serializability, max depth (`32`), and max UTF-8 serialized size (`262,144` bytes). Raw execution `input` stays on `Execution` and is not duplicated into `OutboxEvent.payload`.
  - _Tenant-Isolated Idempotency_: Client `idempotencyKey` is mandatory (`/^[A-Za-z0-9._:-]{1,128}$/`); missing, empty, or malformed keys are rejected prior to any database transaction without generating random fallback keys or storing nullable `OutboxEvent.idempotencyKey` rows. Valid keys are SHA-256 hashed with workspace scope (`exec_req_v1:<sha256>`) and paired with a SHA-256 `requestFingerprint` covering actor, workspace, workflow, version, trigger type, and canonical input. Identical retries reuse the existing record (`status: 'reused_existing'`); differing requests fail with `ConflictError`; concurrent `P2002` collisions roll back cleanly and resolve fail-closed via one fresh independently authorized lookup validating both outbox metadata and the referenced `Execution`.
  - _Idempotency Lifecycle & Reliability Boundaries_: Request deduplication is enforced solely by `OutboxEvent.idempotencyKey` while that `OutboxEvent` record remains retained (the current schema does not contain a separate permanent idempotency ledger), so future outbox archival/deletion must preserve the intended deduplication window. Moreover, atomic request creation (`Execution` + `OutboxEvent`) provides durable request persistence, whereas downstream worker delivery remains at-least-once and requires idempotent execution consumers.
  - _Tenant-Scoped Reads & Outbox Boundary_: `getExecutionById` and `listExecutions` provide bounded cursor pagination and optional filters strictly within `actor.workspaceId`. Live tests in `packages/database/test/integration/execution-outbox.spec.ts`.
- **Reliable Transactional Outbox Delivery State, Leases, Retries & Crash Recovery (`OutboxDeliveryRepository`, Milestone 2C-C3B)**:
  - _Additive Lease Migration (`20261201160707_add_outbox_lease_fields`)_: Adds nullable `leaseOwner`, `leaseToken`, `leaseExpiresAt`, and composite `OutboxEvent_status_leaseExpiresAt_idx` index on `OutboxEvent` while preserving `20261110151711_init`, all existing rows, and the unique `idempotencyKey` constraint.
  - _Atomic Claiming (`claimDueOutboxEvents`)_: Uses parameterized PostgreSQL `FOR UPDATE SKIP LOCKED` over bounded batches (`1..100`, default `10`, deterministic `COALESCE(nextRetryAt, createdAt) ASC, createdAt ASC, id ASC` ordering) to claim due `PENDING` events and recover expired `PROCESSING` leases (`retryCount + 1 < maxAttempts`), issuing fresh UUID `leaseToken` fencing tokens (`gen_random_uuid()::text`), trusted worker `leaseOwner` identifiers, and database-clock `leaseExpiresAt` (`1,000..3,600,000` ms, default `30,000` ms). Expired claims at `maxAttempts` transition directly to terminal `FAILED`. Note: `SKIP LOCKED` prioritizes throughput and lock-free worker concurrency over strict FIFO ordering across parallel workers.
  - _Lease Fencing & State Transitions (`markOutboxDeliverySucceeded`, `markOutboxDeliveryFailed`)_: Enforces exact `id`, `status = 'PROCESSING'`, `leaseOwner`, `leaseToken`, and DB-clock `leaseExpiresAt > NOW()` inside final atomic SQL `UPDATE ... RETURNING` statements, throwing typed `OutboxLeaseConflictError` / `ResourceNotFoundError` for stale, wrong-token, expired, or terminal calls. Successful ack transitions to `PROCESSED` without modifying `retryCount`, `payload`, `Execution.status`, or `idempotencyKey`.
  - _Retry Backoff & Exhaustion (`computeOutboxRetryDecision`)_: Uses bounded overflow-safe exponential backoff (default `maxAttempts = 5`, `baseDelayMs = 1,000`, `maxDelayMs = 300,000`), persisting sanitized `lastError` summaries (max 500 chars; secrets/URIs/stacks/SQL redacted) until retryable failures reach `maxAttempts` or a non-retryable failure triggers immediate terminal `FAILED`.
  - _Trust Boundary, Duplicate Delivery & Next Milestone_: `OutboxDeliveryRepository` is an internal worker-facing trust boundary (never exposed to public HTTP endpoints). Crashes between downstream publish and DB ack trigger re-delivery under at-least-once semantics, so downstream consumers must deduplicate via stable event identity. Actual BullMQ/Redis publishing, `NodeExecution`/`ApprovalRequest` repositories, and workflow execution belong to subsequent milestones (`2C-C4B` and `Phase 3`). Live tests in `packages/database/test/integration/outbox-delivery-lifecycle.spec.ts`.
- **Execution Lifecycle Persistence & Durable Execution Event History (`ExecutionLifecycleRepository`, `ExecutionEventRepository`, Milestone 2C-C4A)**:
  - _Transition State Machine_: Centralizes allowed C4A transitions (`PENDING -> RUNNING`, `RUNNING -> COMPLETED`, `RUNNING -> FAILED`) while failing closed for deferred statuses (`PAUSED`, `WAITING_FOR_APPROVAL`, `CANCELLED`), direct `PENDING -> COMPLETED`, repeated starts (`ALREADY_RUNNING`), and terminal overwrites (`ALREADY_TERMINAL`) via `ExecutionTransitionConflictError`.
  - _Atomic Lifecycle & Sequence Writes_: `startExecution`, `completeExecution`, and `failExecution` require internal `TrustedExecutionRuntimeContext` (`{ workerId }`), acquire a row-level `SELECT ... FOR UPDATE` lock on the parent `Execution`, update `status` and database-clock `startedAt`/`completedAt` while preserving `workspaceId`, `workflowId`, `workflowVersionId`, `input`, and `OutboxEvent` rows, and atomically append a monotonically sequenced `ExecutionEvent` (`COALESCE(MAX("sequence"), 0) + 1`, protected by `@@unique([executionId, sequence])`: `EXECUTION_STARTED`, `EXECUTION_COMPLETED`, `EXECUTION_FAILED`).
  - _Output & Error Semantics_: `completeExecution` preserves omitted `output` as `Prisma.DbNull` vs explicit `null` as `Prisma.JsonNull`, validates bounded plain JSON (`depth <= 32`, `bytes <= 262,144`), and clears `error`. `failExecution` persists sanitized structured errors (`code`, redacted `message`, optional `retryable`/`details`) without leaking stack traces, URIs, credentials, or SQL strings.
  - _Tenant-Safe History Reads & Boundaries_: `ExecutionEventRepository.listExecutionEvents` and `getExecutionEvent` enforce `execution:read`, strict workspace + execution ownership, deterministic `sequence ASC, id ASC` pagination, and cross-tenant/cross-execution cursor rejection (`ResourceNotFoundError` / `ValidationFailedError`). Live tests in `packages/database/test/integration/execution-lifecycle-history.spec.ts`.
- **Durable NodeExecution Checkpoints, Attempt Lifecycle & History (`NodeExecutionRepository`, Milestone 2C-C4B)**:
  - _Single-Row Checkpoint & Historical Events_: One `NodeExecution` row (`@@unique([executionId, nodeId])`) stores the current durable checkpoint for a logical workflow node, while `ExecutionEvent` preserves historical attempt transitions (`NODE_ATTEMPT_STARTED`, `NODE_ATTEMPT_COMPLETED`, `NODE_ATTEMPT_FAILED`) ordered alongside execution lifecycle events in one execution-local monotonic sequence.
  - _Published Identity & Parent State Invariants_: Mutations require `TrustedExecutionRuntimeContext` (`{ workerId }`), acquire locks in strict **Execution → NodeExecution → ExecutionEvent** order inside one transaction, assert parent `Execution.status === RUNNING`, and verify `nodeId` directly against the immutable `WorkflowVersion.definition` (using published `nodeType` and ignoring `Workflow.draftGraph`).
  - _Transition Matrix & Stale-Attempt Fencing_: Supports `(none | PENDING) -> RUNNING` (`attempt = 1` via `startNodeAttempt`), `RUNNING -> COMPLETED | FAILED` (`completeNodeAttempt` / `failNodeAttempt` requiring `expectedAttempt`), and explicit `FAILED -> RUNNING` retries (`beginNextNodeAttempt` incrementing `attempt`, bounded by `maxAttempts`, clearing stale `completedAt`/`output`/`error`). Stale `expectedAttempt < current.attempt` writes fail with `NodeExecutionConflictError('STALE_ATTEMPT')`. `WAITING_FOR_APPROVAL`, `SKIPPED`, and `CANCELLED` remain deferred.
  - _JSON/Error Contracts & Tenant Reads_: Preserves `Prisma.DbNull` vs `Prisma.JsonNull` and bounded JSON (`depth <= 32`, `bytes <= 262,144`) on `input`/`output`, sanitizes failure errors (`ExecutionFailureInput`), and exposes `getNodeExecutionCheckpoint` / `listNodeExecutionCheckpoints` (`execution:read`, rejecting cross-tenant/cross-execution cursors). Also adds optional `nodeId` filtering to `ExecutionEventRepository.listExecutionEvents`.
  - _Boundaries & Next Milestone_: Does not implement distributed node worker leases, heartbeats, crash recovery of abandoned `RUNNING` nodes, mid-step resumption, automatic retry backoff scheduling, or the DAG runtime engine. `ApprovalRequest` lifecycle persistence belongs to Milestone `2C-C4C`; queue dispatch and workflow execution belong to `Phase 3`. Live tests in `packages/database/test/integration/node-execution-checkpoints.spec.ts`.
- **ApprovalRequest Persistence, Authorized Human Decisions & Audit History (`ApprovalRepository`, Milestone 2C-C4C)**:
  - _Schema & Attempt Identity_: Additive migration `20261202154500_add_approval_request_attempt` adds `ApprovalRequest.nodeAttempt` (`@default(1)`) and `@@unique([nodeExecutionId, nodeAttempt])`, binding each approval request strictly to an execution attempt (`OBSOLETE_ATTEMPT` rejection if `NodeExecution.attempt` advances).
  - _Trusted Creation vs Authorized Human Decisions_: `createApprovalRequest(runtime, input)` requires internal `TrustedExecutionRuntimeContext` (`{ workerId }`), validates `Execution.status === RUNNING`, `NodeExecution.status === RUNNING` with matching `expectedAttempt`, and `type === 'APPROVAL'` (`ApprovalNodeConfigSchema`) strictly from the immutable pinned `WorkflowVersion.definition` (never `draftGraph`), with identical `PENDING` replay (`created` vs `reused_existing`) and conflicting duplicate rejection. `approveRequest` and `rejectRequest` require `WorkspaceScopedActorContext`, enforce `approval:decide` (`OWNER`/`ADMIN` only, denying `MEMBER`), published gate `policy.roles`, and non-bypassable `assignedToUserId` assignments. (Requests are worker-created with no `requestedByUserId` column, so requester-vs-approver separation is not represented at this layer.)
  - _State Machine, Expiration, Concurrency & Audit Trail_: Permits `PENDING -> APPROVED | REJECTED` under strict **Execution → NodeExecution → ApprovalRequest → ExecutionEvent** row locks (`FOR UPDATE`), failing closed with `ApprovalConflictError` on already-resolved requests (`ALREADY_APPROVED` / `ALREADY_REJECTED`), deferred `EXPIRED`/`CANCELLED` states, and PostgreSQL-clock deadline expiry (`expiresAt <= NOW()` without a background scheduler). Decision `reason`/`metadata` are bounded and sanitized; `ExecutionEvent` (`APPROVAL_REQUESTED`, `APPROVAL_APPROVED`, `APPROVAL_REJECTED`) shares C4A/C4B's monotonic execution-local `sequence`. Tenant-safe `getApprovalRequest`, `listApprovalRequests`, and `listExecutionApprovals` enforce `approval:read` and exclude `actionPayload` from list summaries.
  - _Boundaries & Next Phase_: Does not implement automatic `WAITING_FOR_APPROVAL` execution pausing/resumption, background timeout transitions, notifications, HTTP controllers, or DAG scheduling (deferred to Phase 3). Live tests in `packages/database/test/integration/approval-request-lifecycle.spec.ts`.

## Workflow Core Package

The `@flowforge/workflow-core` package provides pure, framework-independent workflow graph analysis algorithms and deterministic topological ordering:

- **Public APIs**:
  - `analyzeWorkflowGraph(graph: WorkflowGraph): GraphAnalysisResult`: Pure, synchronous function evaluating graph integrity (duplicate node/edge IDs, missing endpoints, directed cycle detection via Kahn's algorithm) and calculating deterministic topological ordering. Note: Two parallel edges between identical nodes with distinct edge IDs remain structurally valid at the integrity analyzer layer. Combined complexity includes binary min-heap topological priority-queue costs ($O((V + E) \log V)$).
  - `validateWorkflowGraphSemantics(graph: WorkflowGraph): WorkflowGraphSemanticsResult`: Staged semantic validator ensuring workflow graphs meet branch integrity and static reachability rules before downstream processing:
    - _Integrity Gating_: Reuses `analyzeWorkflowGraph` first; if structural/topological defects exist, immediately returns `{ success: false, stage: 'integrity', issues }` without emitting misleading reachability errors.
    - _Entry & Terminal Presence_: Requires at least one `INPUT` node and at least one `OUTPUT` node (`MISSING_INPUT_NODE`, `MISSING_OUTPUT_NODE`).
    - _CONDITION Branch Rules_: Requires each `CONDITION` node to have exactly two outgoing edges: one `TRUE` and one `FALSE` branch (`CONDITION_TRUE_BRANCH_MISSING`, `CONDITION_FALSE_BRANCH_MISSING`, `CONDITION_OUTCOME_DUPLICATE`, `CONDITION_EDGE_OUTCOME_MISSING`, `CONDITION_EXTRA_OUTGOING_EDGE`).
    - _Non-Condition Edges_: Strictly forbids `conditionOutcome` metadata on edges originating from non-CONDITION nodes (`NON_CONDITION_EDGE_OUTCOME`).
    - _Static Forward Reachability_: Every node must be reachable from at least one `INPUT` node along directed edges (`UNREACHABLE_FROM_INPUT`). The traversal itself is $O(V + E)$, but the complete staged validator includes Stage 1 heap-based topological sorting.
    - _Static Reverse Reachability_: Every node must be able to reach at least one `OUTPUT` node along directed edges (`CANNOT_REACH_OUTPUT`).
  - `validateWorkflowNodeOutputReferences(graph: WorkflowGraph): WorkflowNodeOutputReferenceValidationResult`: Staged static reference validator verifying that all inspectable `source: 'node_output'` references target existing, strictly upstream DAG ancestors:
    - _Stage 1 (Graph Integrity)_: Reuses `analyzeWorkflowGraph(graph)` to guarantee acyclicity and topological integrity.
    - _Stage 2 (Configuration Validity)_: Reuses `validateWorkflowNodeConfigs(graph)` to ensure node configurations and binding shapes are structurally valid.
    - _Stage 3 (Node-Output Reference Lineage)_: Extracts references from approved typed binding positions and verifies target node existence (`NODE_OUTPUT_REFERENCE_NOT_FOUND`), rejects self-references (`NODE_OUTPUT_REFERENCE_SELF`), and checks strict reverse DAG ancestry (`NODE_OUTPUT_REFERENCE_NOT_UPSTREAM`).
    - _Security & Privacy Model_: Authored identifiers, property paths, and mapping keys legitimately appear in diagnostic paths and messages. Callers must treat diagnostics as potentially sensitive and avoid indiscriminate logging. Raw configs, prompts, and secrets are never copied into diagnostics.
    - _Conditional Branch Boundary_: Static ancestry verifies DAG connectivity, but does not guarantee runtime execution availability when conditional branches (`CONDITION` true/false) skip upstream paths.
  - `validateWorkflowInputReferences(graph: WorkflowGraph): WorkflowInputReferenceValidationResult`: Staged static trigger input reference validator verifying that all inspectable `source: 'input'` references resolve against declared fields across configured `INPUT` nodes:
    - _Stage 1 (Graph Integrity)_: Reuses `analyzeWorkflowGraph(graph)` to guarantee structural and topological integrity.
    - _Stage 2 (Configuration Validity)_: Reuses `validateWorkflowNodeConfigs(graph)` to ensure node configurations and binding shapes are structurally valid.
    - _Stage 3 (Input Reference Scope)_: Resolves references against a unified workflow-level input namespace. Enforces exact case-sensitive field identity, emitting `INPUT_REFERENCE_FIELD_NOT_FOUND` if undeclared, and `INPUT_REFERENCE_FIELD_AMBIGUOUS` if declared across multiple `INPUT` nodes. Unreferenced duplicate fields do not trigger ambiguity errors.
    - _Namespace & Ancestry Boundary_: Input reference scope is workflow-wide and does not require directed graph ancestry between the declaring `INPUT` node and the consuming node. Static resolution verifies declaration existence, not runtime value presence or invocation payloads.
    - _Separation of Concerns_: `validateWorkflowInputReferences` and `validateWorkflowNodeOutputReferences` remain distinct, single-responsibility validators without cross-coupling.
  - `validateWorkflowEntryExitTopology(graph: WorkflowGraph): WorkflowEntryExitTopologyResult`: Staged static entry/terminal boundary topology validator ensuring `INPUT` and `OUTPUT` nodes fulfill DAG boundary rules:
    - _Prerequisite Gating_: Reuses `validateWorkflowGraphSemantics(graph)` directly, which internally runs graph integrity checks. Preserves structural/topological failures (`stage: 'integrity'`) and semantic failures (`stage: 'semantics'`) without duplicate topological sort computations.
    - _Rule A (Zero-Indegree INPUT)_: Every node with `type: 'INPUT'` must have zero incoming edges ($\text{indegree} = 0$). Offending edges emit `INPUT_HAS_INCOMING_EDGE` targeting `['edges', edgeIndex, 'target']`.
    - _Rule B (Zero-Outdegree OUTPUT)_: Every node with `type: 'OUTPUT'` must have zero outgoing edges ($\text{outdegree} = 0$). Offending edges emit `OUTPUT_HAS_OUTGOING_EDGE` targeting `['edges', edgeIndex, 'source']`.
    - _Compound Violations_: Edges directly linking `OUTPUT` to `INPUT` deterministically emit both `OUTPUT_HAS_OUTGOING_EDGE` and `INPUT_HAS_INCOMING_EDGE` in edge-index sequence.
    - _Deterministic Topological Ordering_: Returns `{ success: true, issues: [], topologicalNodeIds }` preserving deterministic topological ordering upon passing.
    - _Multi-Tier Compatibility_: `validateWorkflowGraphSemantics` remains unchanged and permissive of non-terminal OUTPUTs or non-entry INPUTs as long as reachability holds; `validateWorkflowEntryExitTopology` provides the strict boundary contract required for execution.
  - `analyzeWorkflowNodeOutputPathCoverage(graph: WorkflowGraph): WorkflowNodeOutputPathCoverageResult`: Staged static branch-conditioned path coverage analyzer detecting when a valid node-output reference does not lie on every directed path from workflow INPUT entrypoints to the consumer:
    - _Prerequisite Gating_: Staged gating reuses `validateWorkflowEntryExitTopology` (integrity, semantics, entry/terminal boundary) and `validateWorkflowNodeOutputReferences` (node configuration and strict DAG ancestry). Halts immediately preserving original stage and diagnostic issues on any prerequisite failure.
    - _Path Dominance Definition_: Producer node $P$ dominates consumer node $C$ relative to INPUT entrypoints if every directed path from ANY `INPUT` node to $C$ contains $P$.
    - _Producer-Exclusion Traversal_: For each distinct referenced producer $P$, performs forward BFS reachability excluding $P$ starting from all `INPUT` nodes except $P$. If $C$ remains reachable without $P$, an advisory finding (`NODE_OUTPUT_REFERENCE_NOT_ON_ALL_INPUT_PATHS`) is emitted for that reference occurrence.
    - _Advisory Nature vs. Hard Error_: Findings indicate static control-flow risk (e.g. conditional branch skipping or optional bypasses), NOT absolute execution errors or automatic publication blockers. Returns `{ success: true, issues: [], findings: [...] }` without speculative publishability or runtime safety flags (`isPublishable`, `canRun`).
    - _Algorithmic Complexity_: Adjacency construction is $O(V + E)$; reference inspection is $O(R)$; each distinct referenced producer $P$ incurs an $O(V + E)$ forward reachability traversal ($O(V + E + R + P(V + E))$ total for the path coverage pass, alongside prerequisite validator costs).
    - _Diagnostic Sensitivity_: Authored identifiers and property paths legitimately appear in diagnostic paths and messages. Callers must treat diagnostics as potentially sensitive and avoid indiscriminate telemetry logging. Raw payloads, prompts, credentials, and secrets are never copied into findings.
- **Integrity-First Staged Analysis**:
  - _Stage A_: Validates node and edge identifier uniqueness with exact string equality (preserving case and punctuation).
  - _Stage B_: Validates edge referential integrity (sources and targets exist in graph). If any Stage A or B issues are detected, immediately returns failure to prevent misleading cycle diagnoses.
  - _Stage C_: Executes Kahn's topological sort algorithm with a zero-dependency binary min-heap for deterministic tie-breaking ($O((V + E) \log V)$), selecting the lexicographically smallest node ID when multiple zero-indegree nodes are ready.
- **Pure Function Boundary**: Synchronous, free of side effects, does not mutate input graphs, and supports draft nodes (`config: {}`). Static reachability and ancestry are decoupled from runtime condition execution, join scheduling, and publication snapshotting.
- **Build**: `pnpm --filter @flowforge/workflow-core build`
- **Typecheck**: `pnpm --filter @flowforge/workflow-core typecheck`
- **Test**: `pnpm --filter @flowforge/workflow-core test`
- **Lint**: `pnpm --filter @flowforge/workflow-core lint`

### Monorepo Boundaries

Applications and worker processes in the monorepo must not directly import internal source files or implementations across application boundaries. All shared data types and contract definitions must reside in shared packages such as `@flowforge/contracts` and `@flowforge/workflow-core`. Downstream packages consume contracts through workspace dependencies (`@flowforge/contracts: workspace:*`, `@flowforge/workflow-core: workspace:*`) with Turborepo ensuring upstream declaration compilation precedes downstream typechecking and builds (`dependsOn: ["^build"]`).

## Automated Testing

Automated testing is configured using [Vitest](https://vitest.dev):

- **Run API Tests**: `pnpm --filter @flowforge/api test` (runs Vitest in non-watch mode across unit and e2e specs)
- **Run API E2E Tests**: `pnpm --filter @flowforge/api test:e2e`
- **Run Worker Smoke Tests**: `pnpm --filter @flowforge/worker test` (builds and executes compiled process smoke testing)
- **Run Contracts Tests**: `pnpm --filter @flowforge/contracts test` (compiles declarations, executes compile-time type tests, and runs Vitest runtime schema tests)
- **Run Workflow Core Tests**: `pnpm --filter @flowforge/workflow-core test` (compiles declarations, executes compile-time type checks, and runs Vitest DAG analysis tests)
- **Run Database Tests**: `pnpm --filter @flowforge/database test` (generates Prisma client, compiles declarations, typechecks test configs, and runs offline Vitest client, domain model, and safety-guard unit tests across 41 tests)
- **Run Live Database Integration Tests**: `FLOWFORGE_TEST_DATABASE_URL="..." pnpm --filter @flowforge/database test:integration` (runs live PostgreSQL constraint and relationship tests against authorized disposable test database)
- **Monorepo Test Pipeline**: `pnpm run test` (executes Turborepo test task across configured packages with dependencies built first)

### Testing Approaches

- **API Integration Tests**: Instantiate the application via `Test.createTestingModule()` using Supertest against the NestJS HTTP adapter directly without binding to external TCP ports. TypeScript decorator metadata is preserved under NodeNext ESM via SWC (`unplugin-swc`). Neither PostgreSQL nor Redis is required at this stage.
- **Worker Process Smoke Tests**: Launch the compiled worker entrypoint (`dist/main.js`) via `child_process.execFile` with `process.execPath` to verify that the Node.js ESM runtime initializes cleanly, prints the scaffold diagnostic, and exits with code 0 without hanging. The worker currently has no queue processing functionality, and Redis, BullMQ, retries, and workflow execution are not yet implemented.
- **Shared Contracts Dual Testing**:
  - _Compile-Time Type Tests_: Uses native `tsc --noEmit -p tsconfig.test.json` with `@ts-expect-error` directives to verify contract shape, property requirements, and readonly constraints directly against the public package entrypoint.
  - _Runtime Schema Tests_: Uses Vitest (`packages/contracts/test/workflow-schema.spec.ts`) to validate positive parsing, structural data preservation, and negative rejections (unknown node kinds, empty/whitespace IDs, non-finite positions, non-JSON configs, extra keys).
- **Workflow Core Graph Analysis & Boundary Topology Testing**: Uses Vitest (`packages/workflow-core/test`) to validate DAG algorithms, deterministic lexicographic ordering, parallel edge handling, cycle detection, CONDITION branch rules, static reachability, node-output ancestor integrity, input field reference scope, entry/terminal boundary topology, and branch-conditioned path coverage across 389 test cases.
- **Database Client, Schema & Safety Guard Testing**: Uses Vitest (`packages/database/test/client.spec.ts` and `packages/database/test/safety-guard.spec.ts`) to validate client factory initialization, zero-connection import safety, offline operation with unset DATABASE_URL, error handling without credential leakage, model delegates, schema invariants, typed domain shapes, and strict URL/environment safety guard rejection/acceptance rules across 41 offline unit test cases.
- **Database Live Integration Testing**: Uses Vitest (`packages/database/test/integration/live-schema.spec.ts`) to validate PostgreSQL-enforced unique constraints, compound indexes, restrictive foreign key retention (`onDelete: Restrict`), child runtime cascade deletions (`onDelete: Cascade`), reviewer audit preservation (`onDelete: SetNull`), transactional outbox polling indexes, and complex JSONB payload round-tripping across 12 live test cases against a disposable PostgreSQL database authorized strictly via `FLOWFORGE_TEST_DATABASE_URL`.

## Continuous Integration

Automated continuous integration is defined in [`.github/workflows/ci.yml`](./.github/workflows/ci.yml) and executes on Ubuntu runners (`ubuntu-latest`) using Node.js 26 and pnpm 12 with a dedicated `postgres:17-alpine` service container.

### CI Workflow Triggers

- `push` to `main`
- `pull_request` targeting `main`
- Manual trigger via `workflow_dispatch`

### Executed Verification Pipeline

The single `quality-and-tests` job validates the entire engineering foundation with read-only repository permissions (`contents: read`):

1. **Frozen Dependency Installation**: `pnpm install --frozen-lockfile`
2. **Code Formatting Check**: `pnpm run format:check`
3. **Root ESLint Check**: `pnpm run lint:root`
4. **Workspace ESLint Check**: `pnpm run lint`
5. **Database Schema Validation**: `pnpm --filter @flowforge/database db:validate`
6. **Workspace Package Build**: `pnpm run build`
7. **Workspace Production Typecheck**: `pnpm run typecheck`
8. **Test Configuration Typechecks**:
   - `pnpm --filter @flowforge/api typecheck:test`
   - `pnpm --filter @flowforge/worker typecheck:test`
   - `pnpm --filter @flowforge/contracts typecheck:test`
   - `pnpm --filter @flowforge/workflow-core typecheck:test`
   - `pnpm --filter @flowforge/database typecheck:test`
9. **Automated Offline Test Suite**: `pnpm run test` (API unit/e2e tests, worker process smoke test, contracts tests, workflow-core DAG analysis tests, database client and schema tests)
10. **Database Migration Deployment in CI**: `pnpm --filter @flowforge/database db:migrate:deploy` against CI PostgreSQL service container
11. **Live Database Integration Tests in CI**: `pnpm --filter @flowforge/database test:integration` against CI PostgreSQL service container

Developers can execute these exact commands locally in sequence to reproduce CI validation.

## Architecture and Documentation

Detailed product requirements, architecture specifications, engineering decisions, and operational guides are maintained in the root documents and `/docs`:

- [Product Requirements Document (PRD.md)](./PRD.md): Authoritative product scope, user personas, core user journeys, functional requirements, and node specifications.
- [System Architecture Document (ARCHITECTURE.md)](./ARCHITECTURE.md): Architecture principles, current implemented baseline, target distributed execution model, data architecture, reliability, and security boundaries.
- [Technical Decision Register (TECHNICAL_DECISIONS.md)](./TECHNICAL_DECISIONS.md): Governance record and index of all approved and proposed technology and architectural choices.
- [Implementation & Development Plan (DEVELOPMENT_PLAN.md)](./DEVELOPMENT_PLAN.md): Implementation roadmap, Phase 1–4 execution breakdown, dependency critical path, and acceptance criteria.
- [Engineering Progress Log (DEVELOPMENT_LOG.md)](./DEVELOPMENT_LOG.md): Evidence-backed historical journal of completed, in-progress, and planned development milestones.
- [Changelog (CHANGELOG.md)](./CHANGELOG.md): Chronicle of repository modifications and unreleased foundation changes.
- [Architecture Decision Records (ADRs)](./docs/adr):
  - [ADR-0001: Monorepo and Application Boundaries](./docs/adr/0001-monorepo-and-application-boundaries.md)
  - [ADR-0002: Asynchronous API and Worker Separation](./docs/adr/0002-asynchronous-api-worker-separation.md)
  - [ADR-0003: DAG Workflows and Immutable Versions](./docs/adr/0003-dag-workflows-and-immutable-versions.md)
  - [ADR-0004: At-Least-Once Processing and Reliability](./docs/adr/0004-at-least-once-processing-and-reliability.md)
