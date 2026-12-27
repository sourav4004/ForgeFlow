# FlowForge AI — System Architecture Document

**Document Version**: 1.0.0  
**Status**: APPROVED BASELINE  
**Milestone**: 1F-A  
**Target Architecture Implementation**: Phase 2 through Phase 4

---

## 1. Architecture Principles

The FlowForge AI architecture adheres to nine foundational engineering principles:

1. **Separation of Concerns**: User interaction (Next.js), API gateway and lifecycle management (NestJS), background processing (Node.js worker), and data contracts (`@flowforge/contracts`) reside in decoupled, single-responsibility domains.
2. **Cohesive, Modular Boundaries**: Applications and shared packages communicate exclusively across public, typed boundaries. Monorepo applications are prohibited from reaching into internal source files of sibling packages.
3. **Framework-Independent Domain Logic**: Workflow validation, DAG topological sorting, and execution state machines are modeled in pure TypeScript without coupling to NestJS, Next.js, or Express runtime classes.
4. **Strong Typing & Runtime Schema Validation**: Static TypeScript types are enforced across the workspace. All untrusted external inputs (API payloads, LLM responses, tool invocation results) are validated at runtime using Zod.
5. **Asynchronous, Durable Execution**: Long-running or multi-step operations must never block HTTP request threads. Executions are dispatched to distributed queues (BullMQ/Redis) and processed by independent worker runtimes.
6. **Immutable Published Workflows**: To ensure auditability and deterministic graph definitions, workflow definitions are snapshotted into immutable versions upon publishing. Executions execute against a frozen version snapshot, never an active draft. (Note: Immutable versions guarantee structural workflow definition reproducibility; they do NOT guarantee identical LLM generation results, unchanged model behavior, identical external API responses, or exactly-once external side effects).
7. **Testable Failure & Recovery Behavior**: Worker restarts, network timeouts, and external service errors are treated as routine occurrences. Workflows define explicit retry policies and durable checkpoints.
8. **Secure External Side-Effect Execution**: External tool execution (via Model Context Protocol) is gated by workspace authorization and human-in-the-loop approval before executing mutating actions.
9. **No Fake Guarantees**: External operations cannot guarantee exactly-once execution without third-party idempotency support. The system explicitly designs for at-least-once execution and external reconciliation.

---

## 2. Current Implemented Architecture (Phase 3D-A Baseline)

The repository implements Phase 1 Engineering Foundation, Phase 2A Shared Contracts & Node Configurations, Phase 2B Workflow Graph Core & DAG Publish-Readiness, Phase 2C PostgreSQL 17 Migrations & Repository Layer, Phase 3A Deterministic Linear Execution Runtime (`INPUT -> TRANSFORM -> OUTPUT`), Phase 3B-A User Authentication & Trusted Actor Guard, Phase 3B-B Functional Backend APIs (`apps/api`), Phase 3C Functional Web Console (`apps/web`), and Phase 3D-A Reliable Asynchronous Execution Engine (`OutboxRelay` -> Redis 7.4/BullMQ -> `ExecutionQueueWorker` -> PostgreSQL checkpoints + lease recovery + bounded UI polling). Branching DAG scheduling, LLM/MCP node execution, workspace invitations, approval HTTP endpoints, full React Flow 7-node UI, and SSE streams remain deferred to Phase 3D-B+ and Phase 4.

```mermaid
flowchart LR
    subgraph Monorepo["FlowForge AI Monorepo (pnpm workspaces + Turborepo)"]
        direction TB
        subgraph Apps["Applications (apps/)"]
            WEB["@flowforge/web<br/>Next.js 16.4.5<br/>Port 3000<br/>(Console & Live Polling)"]
            API["@flowforge/api<br/>NestJS 12.3.2<br/>Port 4000<br/>(/api/v1 Auth, Workspaces, Workflows, Executions)"]
            WORKER["@flowforge/worker<br/>Node.js 26 ESM<br/>(OutboxRelay, BullMQ Consumer, Lease Sweep)"]
        end

        subgraph Packages["Shared Packages (packages/)"]
            CONTRACTS["@flowforge/contracts<br/>Zod 4 Schemas & DTOs<br/>(WorkflowGraph, Auth, NodeConfigs)"]
            WORKFLOW_CORE["@flowforge/workflow-core<br/>Pure DAG Engine & Diagnostics<br/>(Publish-Readiness)"]
            DATABASE["@flowforge/database<br/>Prisma 7 & PostgreSQL 17 Repos<br/>(AuthSession, Tenant, Publish, Outbox, Lifecycle, Approval)"]
        end
    end

    API -->|workspace:*| CONTRACTS
    API -->|workspace:*| DATABASE
    WEB -->|workspace:*| CONTRACTS
    WEB -->|workspace:*| WORKFLOW_CORE
    WEB -->|HTTP + Cookie/Bearer| API
    WORKFLOW_CORE -->|workspace:*| CONTRACTS
    DATABASE -->|workspace:*| CONTRACTS
    DATABASE -->|workspace:*| WORKFLOW_CORE
    WORKER -->|workspace:*| CONTRACTS
    WORKER -->|workspace:*| WORKFLOW_CORE
    WORKER -->|workspace:*| DATABASE
```

### 2.1 Implemented & Verified Components

- **`apps/web`**: Next.js 16.4.5 App Router application with React 19.3.1 serving a functional authenticated workflow console on port 3000 (`/`, `/login`, `/register`, `/app`, `/app/workspaces`, `/app/workflows`, `/app/workflows/[workflowId]`, `/app/workflows/[workflowId]/versions/[versionId]`, `/app/executions`, `/app/executions/[executionId]`). Stores short-lived access JWTs strictly in memory, restores sessions via `HttpOnly` refresh cookies (`credentials: 'include'`) with single-flight `/auth/refresh` deduplication, provides a modular SVG+HTML visual workflow editor for `INPUT`, `TRANSFORM`, and `OUTPUT` nodes consuming `@flowforge/contracts` & `@flowforge/workflow-core`, respects `OWNER`/`ADMIN`/`MEMBER` permissions, displays immutable `WorkflowVersion` snapshots, initiates `PENDING` executions using mandatory `Idempotency-Key` headers, and polls non-terminal executions with bounded backoff to render live `Node Checkpoints`, `ExecutionEvent` history, and final `output` or `error` until reaching terminal status.
- **`apps/api`**: NestJS 12.3.2 application operating under NodeNext ESM on port 4000 with global prefix `api/v1`, exposing public `GET /api/v1/health`, Phase 3B-A authentication endpoints (`/api/v1/auth/*`), and Phase 3B-B/3D-A tenant-scoped REST APIs (`/api/v1/workspaces`, `/workflows`, `/publish`, `/versions`, `/executions`, `/executions/:executionId/nodes`, `/executions/:executionId/events`) with strict Zod validation, `Idempotency-Key` execution deduplication (`HTTP 202` returning `PENDING` `Execution` + transactional `OutboxEvent` without touching Redis directly), Argon2id password hashing, HS256 access JWTs, `Origin`/CORS allowlisting, `JwtAuthGuard`, `@CurrentActor()`, `WORKSPACE_PERMISSION_MATRIX` enforcement, and `SanitizedHttpExceptionFilter`.
- **`apps/worker`**: Standalone Node.js 26 ESM runtime (`FlowForgeWorkerService` in `src/main.ts` plus `@flowforge/worker/runtime`) implementing Phase 3A's `DeterministicWorkflowRunner` (`INPUT -> TRANSFORM -> OUTPUT` linear executor) and Phase 3D-A's asynchronous pipeline: `ExecutionOutboxRelay` claiming `EXECUTION_REQUESTED` outbox rows and dispatching minimal queue jobs to BullMQ/Redis `7.4` (`noeviction`) before acknowledging `PROCESSED`; `ExecutionQueueWorker` validating payloads and reloading authoritative `Execution` & immutable `WorkflowVersion.definition` directly from PostgreSQL; plus periodic expired `RUNNING` lease sweeping (`ExecutionLifecycleRepository.findExpiredRunningExecutionIds`) and checkpoint-aware crash recovery alongside the guarded local demo CLI (`pnpm --filter @flowforge/worker demo`).
- **`packages/contracts`**: Framework-independent shared contract package exporting health probes, authentication Zod schemas/DTOs, workflow graph/node config schemas, execution DTOs, and `NodeExecutionSummaryDto` / `NodeExecutionListResponseDto`.
- **`packages/workflow-core`**: Standalone, framework-independent pure DAG analysis and static publish-readiness engine (`validateWorkflowPublishReadiness`, `analyzeWorkflowGraph`, etc.).
- **`packages/database`**: Standalone PostgreSQL 17 database package (`prisma/schema.prisma`, `prisma.config.ts`, `5` applied migrations including `20261219000000_add_execution_lease_fields`, `@prisma/adapter-pg`, URL safety guards) exporting `11` domain models, `5` enums, `WORKSPACE_PERMISSION_MATRIX`, `AuthRepository`, `WorkspaceRepository`, `WorkflowRepository`, `WorkflowPublicationRepository`, `ExecutionRepository`, `OutboxDeliveryRepository` (`eventTypes` claim filtering), `ExecutionLifecycleRepository` (execution lease acquisition, reclaim with `EXECUTION_LEASE_RECLAIMED`, and expiry lookup), `ExecutionEventRepository`, `NodeExecutionRepository`, and `ApprovalRepository`.
- **Tooling & Orchestration**: pnpm 12.16.1 workspaces, Turborepo 2.11.10 task pipeline, TypeScript 6.0.3 strict base, ESLint 10.14.0 flat config, Prettier 3.9.10, and Prisma 7.9.1.

### 2.2 Current Limitations (Deferred to Phase 3D-B+ & Phase 4)

- **General DAG Execution**: Only linear `INPUT -> TRANSFORM -> OUTPUT` graphs are executable in Phase 3D-A; `CONDITION` branching, joins, parallel scheduling, automatic per-node retry policies, `LLM`, `MCP_TOOL`, and `WAITING_FOR_APPROVAL` pause/resume remain deferred to Phase 3D-B+ and Phase 4.
- **SSE & Deferred API Capabilities**: Redis Pub/Sub SSE event streaming (current UI uses bounded polling against `GET .../executions/:id`, `/nodes`, and `/events`), workspace invitations/member management, approval decision HTTP endpoints, password reset email delivery, email verification, OAuth/SSO, MFA, and Redis-backed distributed rate limiting (`@nestjs/throttler` currently runs process-local in memory) remain deferred to Phase 3D+ and Phase 4.
- **Frontend Canvas Scope**: Phase 3C provides interactive visual authoring for `INPUT`, `TRANSFORM`, and `OUTPUT` nodes (other node kinds are preserved read-only on canvas). Full React Flow (`@xyflow/react`) 7-node UI, SSE real-time execution streaming, and in-app human approval decision UI remain scheduled for Phase 4.

---

## 3. Target Architecture (Phase 2–4 Roadmap)

The planned target architecture introduces persistent relational storage, distributed queueing, an execution engine, real-time event streaming, and Model Context Protocol (MCP) integrations (Note: PostgreSQL and Redis are the approved architectural choices; version numbers such as PostgreSQL 16 and Redis 7 represent candidate baseline examples to be finalized during Phase 2 infrastructure setup):

```mermaid
flowchart TD
    Client["Client Browser<br/>(React Flow Canvas + SSE)"]

    subgraph EdgeFrontend["Frontend Layer (apps/web)"]
        NextApp["Next.js App Router<br/>(SSR, UI, Canvas Canvas)"]
    end

    subgraph APILayer["Backend API Service (apps/api)"]
        NestGateway["NestJS API Gateway<br/>(REST Controllers, Auth, SSE Stream)"]
        ValidationService["DAG Validation & Versioning Service"]
        QueueProducer["Job Producer<br/>(BullMQ Dispatcher)"]
    end

    subgraph DataStorage["Persistence & Cache"]
        Postgres[("PostgreSQL 16<br/>(Workflows, Versions, Executions, State)")]
        RedisQueue[("Redis 7<br/>(BullMQ Queues & Pub/Sub)")]
    end

    subgraph WorkerLayer["Asynchronous Worker (apps/worker)"]
        BullMQConsumer["BullMQ Worker Runtime"]
        DAGExecutor["DAG Engine / LangGraph Runtime"]
        EventDispatcher["Event Stream Publisher"]
        MCPClientGateway["MCP Tool Gateway<br/>(Official MCP TypeScript SDK)"]
    end

    subgraph ExternalServices["External Infrastructure"]
        LLMProviders["LLM Providers<br/>(Gemini, Anthropic, OpenAI)"]
        MCPServers["MCP Servers<br/>(GitHub, Filesystem, Custom Tools)"]
    end

    Client -->|HTTPS / REST| NextApp
    NextApp -->|API Requests| NestGateway
    Client -->|SSE Connection| NestGateway

    NestGateway -->|Prisma ORM| Postgres
    NestGateway -->|Enqueue Jobs| RedisQueue

    RedisQueue -->|Pop Job| BullMQConsumer
    BullMQConsumer --> DAGExecutor
    DAGExecutor -->|Persist Node State| Postgres
    DAGExecutor -->|Publish Events| RedisQueue
    RedisQueue -->|Pub/Sub Event Feed| NestGateway

    DAGExecutor -->|Inference Calls| LLMProviders
    DAGExecutor -->|Tool Invocations| MCPClientGateway
    MCPClientGateway -->|STDIO / SSE| MCPServers
```

---

## 4. Monorepo Organization & Boundaries

### 4.1 Monorepo Directory Layout

```text
flowforge-ai/
├── apps/
│   ├── web/                # Frontend application (@flowforge/web)
│   ├── api/                # Backend API service (@flowforge/api)
│   └── worker/             # Deterministic execution worker & demo CLI (@flowforge/worker)
├── packages/
│   ├── contracts/          # Public Zod DTOs, workflow graph & node configs (@flowforge/contracts)
│   ├── workflow-core/      # Pure DAG analysis & publish-readiness engine (@flowforge/workflow-core)
│   └── database/           # Prisma 7 client, migrations, and tenant-safe repos (@flowforge/database)
├── infra/                  # Docker PostgreSQL initialization scripts
├── docs/                   # Architecture Decision Records (ADRs) and specs
├── turbo.json              # Task dependency graph and caching rules
└── pnpm-workspace.yaml     # Monorepo workspace package definitions
```

### 4.2 Monorepo Boundary Rules

1. **Public Contracts Boundary**: All shared interfaces, DTOs, and schema types must reside in `packages/contracts`. Consumers import types exclusively from `@flowforge/contracts`.
2. **No Peer Application Imports**: Code in `apps/api` must never import from `apps/web` or `apps/worker` (and vice-versa).
3. **Workspace Linking**: Workspace dependencies must use `"workspace:*"`.
4. **Upstream Declaration Compilation**: Turborepo enforces `"typecheck": { "dependsOn": ["^build"] }` and `"test": { "dependsOn": ["^build"] }`, ensuring upstream declarations in `packages/` build before downstream consumers typecheck or test.
5. **Framework-Agnostic Domain Packages**: `packages/contracts`, `packages/workflow-core`, and `packages/database` remain decoupled from NestJS/Next.js HTTP layers.

---

## 5. Request & Execution Lifecycles

### 5.1 Implemented Request Lifecycle: Liveness Probe

```mermaid
sequenceDiagram
    participant Client
    participant Express as Express Adapter
    participant HealthCtrl as HealthController
    participant Contracts as @flowforge/contracts

    Client->>Express: GET /api/v1/health
    Express->>HealthCtrl: check()
    HealthCtrl->>Contracts: Implements HealthResponse
    HealthCtrl-->>Express: { status: 'ok', service: 'flowforge-api' }
    Express-->>Client: 200 OK (application/json)
```

### 5.2 Target Execution Request Lifecycle (Planned)

```mermaid
sequenceDiagram
    participant User as Developer / Webhook
    participant API as NestJS API Gateway
    participant DB as PostgreSQL
    participant Queue as Redis / BullMQ
    participant Worker as Background Worker
    participant LLM as LLM Provider
    participant MCP as MCP Tool Gateway

    User->>API: POST /api/v1/workflows/:id/execute { inputs }
    API->>DB: Load WorkflowVersion (immutable snapshot)
    API->>API: Validate inputs against INPUT node schema (Zod)
    API->>DB: Insert Execution (status: PENDING)
    API->>Queue: Enqueue execution job (executionId, versionId)
    API-->>User: 202 Accepted { executionId, status: 'PENDING' }

    Queue->>Worker: Consume job
    Worker->>DB: Update Execution (status: RUNNING)
    Worker->>Queue: Publish EXECUTION_STARTED event

    loop For each topological node in DAG
        Worker->>DB: Insert NodeExecution (status: RUNNING)
        alt LLM Node
            Worker->>LLM: Generate completion
            LLM-->>Worker: Structured output
        else MCP Tool Node
            Worker->>MCP: Execute tool (args)
            MCP-->>Worker: Tool execution result
        else Approval Node
            Worker->>DB: Insert ApprovalRequest (status: PENDING)
            Worker->>DB: Update Execution (status: WAITING_FOR_APPROVAL)
            Worker->>Queue: Publish APPROVAL_REQUIRED event
            Note over Worker: Execution suspends until human decision
        end
        Worker->>DB: Update NodeExecution (status: COMPLETED)
        Worker->>Queue: Publish NODE_COMPLETED event
    end

    Worker->>DB: Update Execution (status: COMPLETED)
    Worker->>Queue: Publish EXECUTION_COMPLETED event
```

---

## 6. Workflow & Execution State Machine

### 6.1 Workflow Lifecycle (Design-Time)

A workflow progresses through three distinct states:

1. **`DRAFT`**: Mutable canvas graph saved in PostgreSQL. Editable by workspace members.
2. **`VALIDATING`**: Graph is processed by cycle detection and schema check algorithms.
3. **`PUBLISHED`**: Graph is frozen into an immutable `WorkflowVersion` row with an incremented version number (`v1`, `v2`). Once published, the version cannot be mutated.

### 6.2 Execution Lifecycle (Runtime)

An execution follows a deterministic finite state machine:

```mermaid
stateDiagram-v2
    [*] --> PENDING: Job Created
    PENDING --> RUNNING: Worker Picks Up Job
    RUNNING --> WAITING_FOR_APPROVAL: Encounters Approval Node
    WAITING_FOR_APPROVAL --> RUNNING: Action Approved
    WAITING_FOR_APPROVAL --> REJECTED: Action Rejected
    WAITING_FOR_APPROVAL --> EXPIRED: Approval Timeout
    RUNNING --> FAILED: Node Error Exhausts Retries
    RUNNING --> CANCELLED: User Cancels Execution
    RUNNING --> COMPLETED: All Terminal Nodes Succeeded
    FAILED --> [*]
    REJECTED --> [*]
    EXPIRED --> [*]
    CANCELLED --> [*]
    COMPLETED --> [*]
```

### 6.3 Conditional Execution & DAG Traversal Semantics

- **Topological Order vs. Activation**: Topological sorting establishes a valid dependency evaluation sequence, but does not dictate unconditional execution of every node.
- **Branch Selection**: A `CONDITION` node evaluates upstream data and activates specific outbound edges.
- **Skipped Nodes**: Nodes on unselected branches transition to `SKIPPED`. Downstream nodes that depend strictly on skipped outputs are recursively marked `SKIPPED`.
- **Join Semantics (Open Decision)**: When multiple branches converge into a single downstream node, the execution engine must determine whether the join behaves as an `AND` join (all inbound edges must succeed) or an `OR`/`ANY` join (executes as soon as any active path succeeds). Detailed join semantics remain an open technical design decision.

---

## 7. Conceptual Data Architecture

The target relational schema (to be implemented via Prisma in Milestone 2) comprises 13 core entities:

| Entity            | Purpose                                               | Key Relationships                                       |
| ----------------- | ----------------------------------------------------- | ------------------------------------------------------- |
| `User`            | User account and credentials.                         | Has many `WorkspaceMember`.                             |
| `Workspace`       | Tenant boundary for workflows, credentials, and logs. | Has many `Workflow`, `Integration`, `Member`.           |
| `WorkspaceMember` | Associative role (`OWNER`, `EDITOR`, `VIEWER`).       | Belongs to `User` and `Workspace`.                      |
| `Workflow`        | Top-level workflow definition container.              | Belongs to `Workspace`, has many `WorkflowVersion`.     |
| `WorkflowVersion` | Immutable snapshot of a published DAG.                | Belongs to `Workflow`, has many `Execution`.            |
| `Execution`       | Run instance of an immutable `WorkflowVersion`.       | Belongs to `WorkflowVersion`, has many `NodeExecution`. |
| `NodeExecution`   | State and output of an individual node run.           | Belongs to `Execution`.                                 |
| `ExecutionEvent`  | Granular audit and streaming event.                   | Belongs to `Execution`.                                 |
| `ApprovalRequest` | Paused execution approval gate.                       | Belongs to `Execution` and `NodeExecution`.             |
| `Integration`     | Connected external service (e.g., GitHub, Slack).     | Belongs to `Workspace`.                                 |
| `Credential`      | Encrypted authentication secret (AES-256-GCM).        | Belongs to `Integration` or `Workspace`.                |
| `ToolInvocation`  | Log of external MCP tool calls with input/output.     | Belongs to `NodeExecution`.                             |
| `OutboxEvent`     | Transactional outbox for reliable event dispatch.     | Managed by API and Worker transactions.                 |

---

## 8. Reliability & Failure Recovery Model

### 8.1 At-Least-Once Delivery & Idempotency

- **Queue Semantics**: BullMQ provides at-least-once message delivery. A worker failure or crash triggers job visibility timeout and re-delivery.
- **Node Execution Idempotency**: Each node execution is assigned a deterministic idempotency key (`executionId:nodeId:attempt`). When a worker picks up a re-delivered job, it queries `NodeExecution` records in PostgreSQL to skip already completed upstream nodes.
- **External Side-Effect Reality**: External tool executions (e.g., posting a GitHub PR comment) cannot be guaranteed exactly-once without remote idempotency keys. If an external API lacks deduplication support, retrying a timed-out call may result in duplicate actions. The system mitigates this by capturing external response IDs and supporting human approval gates for critical mutations.

### 8.2 Transactional Outbox Pattern & Event Streaming

The architecture strictly distinguishes durable persistence from real-time event streaming:

1. **Durable Database Transactions**: When the API or worker changes execution or node state, it writes the state change (`Execution`, `NodeExecution`) and an `OutboxEvent` or `ExecutionEvent` record within a single atomic PostgreSQL transaction. Writing to PostgreSQL and publishing to Redis do NOT occur in a single distributed transaction.
2. **Leased Relay Claiming & Crash Recovery (Phase 2C-C3B)**: Internal trusted relay workers claim due `PENDING` outbox rows (and reclaim expired `PROCESSING` leases below `maxAttempts`) atomically using `SELECT ... FOR UPDATE SKIP LOCKED` with regenerating UUID `leaseToken` fencing tokens and PostgreSQL-clock `leaseExpiresAt` bounds. Stale or expired workers are fenced from committing acknowledgments or retry transitions (`PROCESSED`, retry `PENDING`, or terminal `FAILED`), while retaining `OutboxEvent` rows and `idempotencyKey` invariants under at-least-once delivery. Workers never mutate `Execution.status` merely by outbox publishing.
3. **Atomic Execution Lifecycle & Sequence Persistence (Phase 2C-C4A)**: `ExecutionLifecycleRepository` locks the parent `Execution` row `FOR UPDATE`, validates `PERMITTED_EXECUTION_TRANSITIONS` (`PENDING -> RUNNING -> COMPLETED | FAILED`), persists DB timestamps, validated `output` (`DbNull` vs `JsonNull`), and sanitized structured errors, and allocates monotonic `ExecutionEvent.sequence` (`COALESCE(MAX(sequence), 0) + 1`) inside the same transaction. Full `RUNNING` execution ownership fencing, heartbeats, and crash recovery of abandoned `RUNNING` executions remain deferred alongside the workflow DAG engine.
4. **NodeExecution Checkpoint Persistence & Attempt Fencing (Phase 2C-C4B)**: `NodeExecutionRepository` maintains one current checkpoint row per `(executionId, nodeId)` while appending historical attempt events (`NODE_ATTEMPT_STARTED`, `NODE_ATTEMPT_COMPLETED`, `NODE_ATTEMPT_FAILED`) to `ExecutionEvent`. All checkpoint writes lock **Execution → NodeExecution → ExecutionEvent** in strict order, assert `Execution.status === RUNNING`, verify node existence and type against the immutable `WorkflowVersion.definition`, and fence stale attempts via `expectedAttempt`. Automatic node retry scheduling, distributed `RUNNING` node worker leases, and DAG traversal remain deferred to Phase 3.
5. **ApprovalRequest Persistence & Authorized Human Decisions (Phase 2C-C4C)**: `ApprovalRepository` persists attempt-bound `ApprovalRequest` rows (`nodeAttempt` + `@@unique([nodeExecutionId, nodeAttempt])` via additive migration `20261202154500_add_approval_request_attempt`) under strict **Execution → NodeExecution → ApprovalRequest → ExecutionEvent** locking (`FOR UPDATE`). Internal `createApprovalRequest` verifies published `WorkflowVersion.definition` `APPROVAL` gates and active `RUNNING` `NodeExecution` attempts; human `approveRequest`/`rejectRequest` enforce `approval:decide` (`OWNER`/`ADMIN`), published gate `policy.roles`, non-bypassable `assignedToUserId` assignments, DB-clock expiration checks (`expiresAt <= NOW()`), terminal immutability (`PENDING -> APPROVED | REJECTED`), sanitized `actionPayload`, and atomic `ExecutionEvent` audit logging (`APPROVAL_REQUESTED`, `APPROVAL_APPROVED`, `APPROVAL_REJECTED`). Automatic workflow suspension/resumption (`WAITING_FOR_APPROVAL`), background expiry, and DAG execution remain deferred to Phase 3.
6. **Minimal Deterministic Execution Runtime Slice (Phase 3A, `@flowforge/worker/runtime`)**: `DeterministicWorkflowRunner` executes strictly linear published `INPUT -> TRANSFORM -> OUTPUT` workflows against live PostgreSQL. C4A `ExecutionLifecycleRepository.startExecution` (`PENDING -> RUNNING`) acts as the atomic admission gate; the single winning worker loads the pinned `WorkflowVersion.definition`, validates readiness via `@flowforge/workflow-core`, computes bounded deterministic node outputs outside database transactions (`InputNodeExecutor`, declarative `TransformNodeExecutor`, `OutputNodeExecutor`), persists per-node C4B checkpoints and `ExecutionEvent` history in short transactions, and finalizes `Execution.status = COMPLETED` with the actual `OUTPUT` payload.
7. **Asynchronous Outbox Relay, BullMQ Dispatch & Execution Lease Recovery (Phase 3D-A)**: `POST .../executions` remains strictly transactional in PostgreSQL (`Execution` + `OutboxEvent`) without touching Redis. `apps/worker`'s `ExecutionOutboxRelay` claims `EXECUTION_REQUESTED` rows (`FOR UPDATE SKIP LOCKED`), submits minimal `{ schemaVersion, outboxEventId, executionId }` payloads to BullMQ (Redis `7.4-alpine` with `noeviction`) using sanitized deterministic `jobId`s before marking `PROCESSED`, and schedules bounded retries on Redis failure. `ExecutionQueueWorker` validates payloads and invokes `DeterministicWorkflowRunner` with DB-backed execution leases (`Execution.leaseOwner`, `leaseToken`, `leaseExpiresAt`, migration `20261219000000_add_execution_lease_fields`), always reloading authoritative tenant/workflow definitions from PostgreSQL, maintaining active leases via non-overlapping `ExecutionLeaseHeartbeat` renewals (`EXECUTION_HEARTBEAT_INTERVAL_MS` < `EXECUTION_LEASE_DURATION_MS`), enforcing `leaseOwner`, `leaseToken`, and DB-clock `leaseExpiresAt > NOW()` inside the parent `Execution` `FOR UPDATE` lock across every `NodeExecutionRepository` mutation, `ExecutionEvent` append, and terminal `completeExecution`/`failExecution` transition, stopping stale workers immediately (`EXECUTION_LEASE_LOST` -> BullMQ `UnrecoverableError`), safely ignoring duplicate deliveries (`ALREADY_TERMINAL`/`ALREADY_RUNNING`), and recovering expired `RUNNING` leases (`EXECUTION_LEASE_RECLAIMED`) from persisted `COMPLETED` node checkpoints. Frontend UI polls execution status, `/nodes`, and `/events` using single-flight coordinated requests (preserving expanded event pagination) until SSE streaming is added.
8. **Durable LLM Invocation Ledger & Stateless Gemini Provider (Phase 3D-B)**: Extends linear planning to `INPUT -> LLM -> OUTPUT` and `INPUT -> TRANSFORM -> LLM -> OUTPUT` using the official `@google/genai@3.11.1` Interactions API (`store: false`, `stream: false`, `automatic_continuation: false`, `retries: { strategy: 'none' }`, `maxRetries: 0`) with worker-only `GEMINI_API_KEY`/`GEMINI_MODEL`/`LLM_REQUEST_TIMEOUT_MS`. Additive migration `20261219120000_add_llm_invocation_ledger` introduces `LlmInvocation` (`@@unique([executionId, nodeId])`, SHA-256 `requestFingerprint`, no raw prompt/API key/thought storage) with lease-fenced `REQUEST_STARTED -> RESPONSE_STORED -> COMPLETED | OUTCOME_UNKNOWN | FAILED` transitions and `LLM_INVOCATION_*` audit events. Recovery reuses `RESPONSE_STORED` without calling Gemini again, marks in-flight `REQUEST_STARTED` or ambiguous timeouts/aborts/network resets as non-retryable `OUTCOME_UNKNOWN` (`LLM_OUTCOME_UNKNOWN` -> BullMQ `UnrecoverableError`), and guarantees at most one automatic invocation per execution/node. Note the conservative false-unknown window if a worker crashes between writing `REQUEST_STARTED` and sending the HTTP request, and that client-side `AbortSignal` does not prove provider-side cancellation.
9. **Document Ingestion & Vector Retrieval Foundation (Phase 3E-A, IN PROGRESS)**: Authenticated `OWNER`/`ADMIN` uploads (`POST /api/v1/workspaces/:workspaceId/documents`, `HTTP 202`) enforce `JwtAuthGuard` + `DocumentUploadPermissionGuard` (`document:upload`, storage readiness `503`) **before** buffering multipart bytes, stream with runtime `DOCUMENT_MAX_BYTES` (`10 MiB` default, `413` on oversize, strict single `file` + optional `displayName`), validate extensions (`.pdf`, `.txt`, `.md`), MIME types, executable/archive signatures, PDF `%PDF-` magic bytes, and strict UTF-8, write random UUID `.bin` artifacts to private `FLOWFORGE_STORAGE_ROOT` (`LocalPrivateDocumentStorage`, rejecting paths inside the detected source repository), and atomically create `Document` (`PENDING_INGESTION`) + identifier-only `DOCUMENT_INGESTION_REQUESTED` outbox rows (compensating disk cleanup on DB failure). `DocumentIngestionOutboxRelay` dispatches to BullMQ queue `flowforge-document-ingestion`; `DocumentIngestionProcessor` claims with DB-clock lease fencing (returning `'skipped_ready'` / `'skipped_failed'` for terminal states), pre-checks PDF page counts via `unpdf@3.1.0` `getDocumentProxy` before extracting text (`200` pages default; no OCR; proxy destroyed on success/failure), chunks deterministically (`2000`/`200`), embeds one chunk per call via worker-only `@google/genai` `gemini-embedding-2` (`768` dims, task-prefixed text, concurrency `3`, coordinated batch `AbortController`, sanitized errors, no `gemini-embedding-001` fallback), and atomically replaces `DocumentChunk` rows in bounded parameterized multi-row batches (`50` rows/query, `15s` tx timeout) + marks `READY`. Retryable errors release to `PENDING_INGESTION` while attempts remain and transition directly `PROCESSING -> FAILED` on the final configured BullMQ attempt (`resolveIsFinalBullMqAttempt`; DB outages during terminal writes remain a documented reconciliation gap). Worker-side `DocumentRetrievalRepository` executes exact parameterized `pgvector` cosine search (`<=>`) strictly scoped by `workspaceId`, `status = 'READY'`, `embeddingModel`, and `embeddingDimensions = 768` without exposing raw vectors or storage keys.
10. **Runtime Compatibility Admission, Preflight Rejection & Auth Origin Hardening (Phase 3D-B.1)**: `@flowforge/workflow-core` exposes `validateWorkflowRuntimeCompatibility()` (`linear-v1`) separating structural schema validity, publish readiness, and current runtime compatibility across frontend, API, and worker without blocking valid workflow publication. `ExecutionRepository.createExecutionRequest` validates the immutable `WorkflowVersion.definition` on NEW requests only after workspace authorization, tenant-scoped lookup, and idempotent replay matching — rejecting unsupported new requests with `WorkflowRuntimeUnsupportedError` (HTTP `422`, `code: 'WORKFLOW_RUNTIME_UNSUPPORTED'`) without creating `Execution`/`OutboxEvent` rows or consuming idempotency keys. For legacy/pre-existing `PENDING` executions, `ExecutionLifecycleRepository.rejectPendingExecutionPreflight` performs a narrowly scoped atomic `PENDING -> FAILED` transition (`startedAt: null`, `completedAt: NOW()`, single `EXECUTION_FAILED` event with `rejectionPhase: 'preflight'`) without broadly weakening `PERMITTED_EXECUTION_TRANSITIONS[PENDING]`, while preserving duplicate safety and transient DB retryability. `OriginValidationGuard` protects all four cookie-setting/authenticated endpoints (`POST /api/v1/auth/{register,login,refresh,logout}`) with strict origin parsing, no `Referer` override of untrusted `Origin`, and mandatory production origin checks (`AUTH_REQUIRE_ORIGIN_FOR_COOKIE_POST` cannot be `false` when `NODE_ENV=production`).
11. **Ephemeral Event Transport (Planned)**: A lightweight background publisher will relay committed `OutboxEvent` records to Redis Pub/Sub. Redis Pub/Sub acts strictly as an ephemeral, fire-and-forget transport for live UI broadcast; it is NOT a durable queue (durable queuing is handled separately by BullMQ backed by Redis data structures).
12. **Frontend Delivery via SSE (Planned)**: The NestJS API will subscribe to Redis Pub/Sub channels and stream events to clients over Server-Sent Events (SSE).
13. **Replay & Catch-Up**: If an SSE connection drops or Redis Pub/Sub messages are lost during network partitions, client reconnect logic requests historical events directly from PostgreSQL (`GET /api/v1/workspaces/:workspaceId/executions/:id/events`), ensuring reliable event recovery without relying on pub/sub persistence.

### 8.3 Retry & Error Classification

- **Transient Failures** (HTTP 429 rate limits, HTTP 503 service unavailable, socket timeouts): Retried automatically using exponential backoff with jitter.
- **Terminal Failures** (Zod schema validation mismatch, HTTP 401/403 permission denied, malformed prompt): Mark the node as `FAILED` immediately without retry.

---

## 9. Security Architecture

### 9.1 Authentication & Workspace Scoping

- **Password & Credential Security (Phase 3B-A)**: Passwords are validated against `PasswordPolicySchema` (12–128 chars, upper+lower+number/symbol, zero control chars), normalized via `normalizeAuthEmail`, and hashed exclusively using Argon2id (`@node-rs/argon2`, `m=19456`, `t=2`, `p=1`). Login runs symmetric Argon2id verification against missing/null-hash users and always returns a generic `"Invalid email or password."` error.
- **Short-Lived JWT Access Tokens & Stateless Revocation Limitation (Phase 3B-A)**: Access tokens are signed strictly with `HS256` (`sub`, `jti`, `iss`, `aud`, `exp`) and verified by `JwtAuthGuard` alongside live `User` row checks to populate `@CurrentActor()` (`actorUserId`, `email`, `name`, `tokenId`). Client-supplied user/workspace headers are never trusted. Because access tokens remain stateless, an already-issued access JWT stays valid until its short `AUTH_ACCESS_TOKEN_TTL_SECONDS` expiry even after logout revokes the refresh session.
- **Opaque Refresh Sessions, Atomic Rotation & Family Revocation (Phase 3B-A)**: Refresh tokens are 256-bit CSPRNG opaque strings stored only as SHA-256 digests (`AuthSession.tokenHash`), scoped to an `HttpOnly`, `SameSite=Lax`, `Path=/api/v1/auth` cookie (`Secure=true` enforced in `production`). `AuthRepository.rotateRefreshSession` uses `SELECT ... FOR UPDATE` with database clock checks; any replay of a rotated/revoked token commits family-wide `AuthSession.revokedAt` revocation before rejecting with HTTP `401`.
- **Origin Validation & Rate Limiting (Phase 3B-A)**: Cookie-authenticated `POST /api/v1/auth/refresh` and `/logout` validate `Origin`/`Referer` against explicit `AUTH_TRUSTED_ORIGINS` (never `*`), and `register`/`login`/`refresh` enforce process-local in-memory rate limits via `@nestjs/throttler` (non-distributed until Redis backing is added).
- **Workspace Authorization Boundary (Phase 3B-B)**: Tenant endpoints (`/workspaces`, `/workflows`, `/publish`, `/versions`, `/executions`) derive actor identity strictly from `@CurrentActor()` (`JwtAuthGuard`) and enforce `WorkspaceMember` permissions through `@flowforge/database`'s `WORKSPACE_PERMISSION_MATRIX` (`OWNER`/`ADMIN` for draft mutations, publishing, and `execution:start`; `MEMBER` read-only; non-members/missing workspaces return `403` anti-enumeration errors).

### 9.2 Secret Storage & Credential Isolation

- External API keys (OpenAI, Anthropic, GitHub Personal Access Tokens) are encrypted at rest using AES-256-GCM with environment-provided master keys.
- Worker runtimes decrypt secrets in-memory only for the duration of the tool or LLM invocation. Secrets are never exposed in execution logs, event streams, or database output columns.

### 9.3 Model Context Protocol (MCP) Security Boundaries

- MCP servers run in isolated subprocesses using the official MCP TypeScript SDK v2 over `stdio` or authenticated HTTP/SSE transports.
- Tool schemas are validated via Zod before invocation.
- Write operations (e.g., modifying git repositories, creating pull requests, issuing review comments) are classified as `PROTECTED_TOOL` and require explicit human-in-the-loop authorization via an `APPROVAL` node.

---

## 10. Testing Architecture

The monorepo enforces a multi-tiered testing strategy:

```mermaid
flowchart TD
    subgraph CurrentTested["Implemented & Tested (Milestone 1E-C)"]
        CompileCheck["Compile-Time Contract Checks<br/>(tsc --noEmit -p tsconfig.test.json)"]
        APIUnitDI["NestJS Dependency Injection & Decorator Metadata<br/>(Vitest + unplugin-swc)"]
        APIE2E["NestJS HTTP Endpoint Integration<br/>(Supertest against AppModule)"]
        WorkerSmoke["Worker Process Bootstrap Smoke Test<br/>(child_process.execFile on compiled dist)"]
    end

    subgraph PlannedTested["Planned Test Suites (Milestones 2–4)"]
        DBIntegration["Prisma Repository & Database Integration Tests<br/>(Testcontainers PostgreSQL)"]
        DAGValidation["DAG Cycle & Connectivity Unit Tests<br/>(Tarjan / Kahn algorithms)"]
        QueueWorkerIntegration["Queue Consumer & Retry Recovery Tests<br/>(BullMQ + Embedded Redis)"]
        E2EWorkflow["Full Workflow Execution E2E Tests<br/>(GitHub PR Review Mock Workflow)"]
    end
```

---

## 11. Containerized Deployment Architecture (Target)

In production and local integration environments, the system deploys as isolated Docker containers coordinated via Docker Compose or container orchestrators:

```mermaid
flowchart LR
    subgraph WebTier["Frontend"]
        WebContainer["flowforge-web<br/>Next.js Container<br/>Port 3000"]
    end

    subgraph APITier["API Gateway"]
        APIContainer["flowforge-api<br/>NestJS Container<br/>Port 4000"]
    end

    subgraph WorkerTier["Background Execution"]
        WorkerContainer["flowforge-worker<br/>Node.js Worker Container"]
    end

    subgraph DataTier["Data Services"]
        PGContainer[("PostgreSQL 16<br/>Port 5432")]
        RedisContainer[("Redis 7<br/>Port 6379")]
    end

    WebContainer -->|Proxy / API Calls| APIContainer
    APIContainer --> PGContainer
    APIContainer --> RedisContainer
    WorkerContainer --> PGContainer
    WorkerContainer --> RedisContainer
```

---

## 12. Technical Risks & Open Architectural Decisions

| Risk / Decision Area                   | Impact                                                                         | Mitigation Strategy                                                                         | Status                     |
| -------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- | -------------------------- |
| **External Side-Effect Duplication**   | Retried tool calls may duplicate external actions (e.g. multiple PR comments). | Enforce human approval on mutating actions; store external response IDs for reconciliation. | **DOCUMENTED REQUIREMENT** |
| **Worker Crash during LLM Invocation** | Long-running LLM calls ($> 30\text{s}$) lost if worker restarts.               | BullMQ job lock renewal (`heartbeat`); persist intermediate node outputs immediately.       | **PLANNED**                |
| **LLM Output Schema Drift**            | LLM responses occasionally deviate from requested JSON schemas.                | Strict Zod validation; retry node with correction prompt on parsing error.                  | **PLANNED**                |
| **MCP Subprocess Security**            | Malicious or buggy MCP servers could exhaust host resources.                   | Execute MCP servers under restricted OS accounts with bounded timeouts.                     | **PLANNED**                |
| **Redis Memory Pressure**              | High execution event volume could exhaust Redis memory.                        | Configure Redis `maxmemory-policy volatile-lru`; stream events directly to PostgreSQL.      | **PLANNED**                |
| **Production Hosting Provider**        | Hosting constraints (AWS ECS vs. Railway vs. DigitalOcean).                    | Containerized multi-stage Docker builds ensure portability across any Docker host.          | **OPEN PROPOSAL**          |
| **Database & Queue Release Versions**  | Specific image and engine tags for PostgreSQL and Redis.                       | PostgreSQL 16.x and Redis 7.x are candidate baselines; exact tags finalized in Phase 2.     | **OPEN PROPOSAL**          |
| **Conditional Branch Join Semantics**  | Behavior of converging nodes following skipped conditional paths.              | Define whether join nodes require all incoming paths or any active path; evaluate in core.  | **OPEN DECISION**          |
| **Database & Queue Release Versions**  | Specific image and engine tags for PostgreSQL and Redis.                       | PostgreSQL 16.x and Redis 7.x are candidate baselines; exact tags finalized in Phase 2.     | **OPEN PROPOSAL**          |
| **Conditional Branch Join Semantics**  | Behavior of converging nodes following skipped conditional paths.              | Define whether join nodes require all incoming paths or any active path; evaluate in core.  | **OPEN DECISION**          |

---

_End of System Architecture Document._
