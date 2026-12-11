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

## 2. Current Implemented Architecture (Phase 3A Baseline)

The repository implements Phase 1 Engineering Foundation, Phase 2A Shared Contracts & Node Configurations, Phase 2B Workflow Graph Core & DAG Publish-Readiness, Phase 2C PostgreSQL 17 Migrations & Repository Layer (tenant isolation, immutable publishing, transactional outbox & lease recovery, execution/node lifecycle history, approval persistence), and Phase 3A Deterministic Linear Execution Runtime (`INPUT -> TRANSFORM -> OUTPUT`). Distributed BullMQ/Redis queue consumers, branching DAG scheduling, LLM/MCP node execution, and HTTP/SSE controllers remain deferred to Phase 3B+.

```mermaid
flowchart LR
    subgraph Monorepo["FlowForge AI Monorepo (pnpm workspaces + Turborepo)"]
        direction TB
        subgraph Apps["Applications (apps/)"]
            WEB["@flowforge/web<br/>Next.js 16.4.5<br/>Port 3000<br/>(Static Homepage)"]
            API["@flowforge/api<br/>NestJS 12.3.2<br/>Port 4000<br/>(GET /api/v1/health)"]
            WORKER["@flowforge/worker<br/>Node.js 26 ESM<br/>(Phase 3A Linear Runtime + Demo CLI)"]
        end

        subgraph Packages["Shared Packages (packages/)"]
            CONTRACTS["@flowforge/contracts<br/>Zod 4 Schemas & DTOs<br/>(WorkflowGraph, NodeConfigs)"]
            WORKFLOW_CORE["@flowforge/workflow-core<br/>Pure DAG Engine & Diagnostics<br/>(Publish-Readiness)"]
            DATABASE["@flowforge/database<br/>Prisma 7 & PostgreSQL 17 Repos<br/>(Tenant, Publish, Outbox, Lifecycle, Approval)"]
        end
    end

    API -->|workspace:*| CONTRACTS
    WORKFLOW_CORE -->|workspace:*| CONTRACTS
    DATABASE -->|workspace:*| CONTRACTS
    DATABASE -->|workspace:*| WORKFLOW_CORE
    WORKER -->|workspace:*| CONTRACTS
    WORKER -->|workspace:*| WORKFLOW_CORE
    WORKER -->|workspace:*| DATABASE
```

### 2.1 Implemented & Verified Components

- **`apps/web`**: Next.js 16.4.5 App Router application with React 19.3.1. Serves a static homepage foundation on port 3000. Verified via Next.js Turbopack production builds, TypeScript checking, and ESLint.
- **`apps/api`**: NestJS 12.3.2 application operating under NodeNext ESM on port 4000. Configured with a global route prefix (`api/v1`). Exposes `GET /api/v1/health`. Verified via Vitest HTTP integration tests (Supertest) and dependency injection metadata tests.
- **`apps/worker`**: Standalone Node.js 26 ESM worker implementing Phase 3A's `DeterministicWorkflowRunner` (`@flowforge/worker/runtime`), linear preflight graph planner (`planPhase3ALinearWorkflow`), pure `InputNodeExecutor`, declarative `TransformNodeExecutor` (`json_pick`, `json_set`, `template_string`, `math_op`), and `OutputNodeExecutor`, atomic C4A admission control, C4B per-node checkpoints, and a guarded local PostgreSQL demo CLI (`pnpm --filter @flowforge/worker demo` strictly targeting `FLOWFORGE_DEMO_DATABASE_URL` / `flowforge_dev`) alongside the `src/main.ts` process scaffold.
- **`packages/contracts`**: Framework-independent shared contract package exporting:
  - System health probe contracts (`HealthResponse`).
  - Workflow graph structural contracts (`WorkflowNodeTypeSchema`, `WorkflowNodeSchema`, `WorkflowEdgeSchema`, `WorkflowGraphSchema`, `WorkflowIdentifierSchema`).
  - Discriminated value bindings (`LiteralBindingSchema`, `InputValueReferenceSchema`, `NodeOutputValueReferenceSchema`, `ValueBindingSchema`).
  - Seven typed node-specific configuration schemas (`INPUT`, `OUTPUT`, `TRANSFORM`, `CONDITION`, `LLM`, `MCP_TOOL`, `APPROVAL`).
  - Discriminated configured node union (`ConfiguredWorkflowNodeSchema`, `ConfiguredWorkflowNode`).
  - Workflow-level node configuration validation and diagnostics (`validateNodeConfig`, `validateWorkflowNodeConfigs`, `formatValidationPath`).
  - Verified via 440 Vitest runtime schema tests and compile-time type constraint testing (`@ts-expect-error`).
- **`packages/workflow-core`**: Standalone, framework-independent pure DAG analysis and static validation engine exporting:
  - Graph structural integrity and deterministic topological sorting (`analyzeWorkflowGraph`).
  - CONDITION branch rules and static forward/reverse reachability (`validateWorkflowGraphSemantics`).
  - Strict entry/terminal boundary topology (`validateWorkflowEntryExitTopology`).
  - Static node-output reference lineage and reverse DAG ancestry (`validateWorkflowNodeOutputReferences`).
  - Workflow-wide trigger input reference scope and ambiguity validation (`validateWorkflowInputReferences`).
  - Branch-conditioned node-output path coverage and advisory dominance analysis (`analyzeWorkflowNodeOutputPathCoverage`).
  - Unified static publish-readiness assessment orchestrating the 5-stage validation pipeline (`validateWorkflowPublishReadiness`).
  - Verified via 389 Vitest runtime unit and integration tests across 7 test files.
- **`packages/database`**: Standalone PostgreSQL 17 database package (`prisma/schema.prisma`, `prisma.config.ts`, 3 applied migrations, `@prisma/adapter-pg`, URL safety guards `assertTestDatabaseUrl` / `verifyLiveTestDatabaseIdentity`) exporting 10 domain models, 5 enums, `WORKSPACE_PERMISSION_MATRIX`, `WorkspaceRepository`, `WorkflowRepository` (with `Prisma.DbNull` cleared-draft semantics), `WorkflowPublicationRepository`, `ExecutionRepository` (transactional outbox + workspace-namespaced SHA-256 idempotency), `OutboxDeliveryRepository` (`FOR UPDATE SKIP LOCKED` + UUID fencing tokens), `ExecutionLifecycleRepository`, `ExecutionEventRepository`, `NodeExecutionRepository` (`expectedAttempt` fencing), and `ApprovalRepository`.
- **Tooling & Orchestration**: pnpm 12.16.1 workspaces, Turborepo 2.11.10 task pipeline, TypeScript 6.0.3 strict base, ESLint 10.14.0 flat config, Prettier 3.9.10, and Prisma 7.9.1.

### 2.2 Current Limitations (Deferred to Phase 3B+ & Phase 4)

- **Queue / Cache & Relay Dispatch**: No Redis connection, BullMQ job producer/consumer, or automated outbox polling relay runs yet (`OutboxDeliveryRepository` provides persistence primitives only).
- **General DAG Execution**: Only linear `INPUT -> TRANSFORM -> OUTPUT` graphs are executable in Phase 3A; `CONDITION` branching, joins, parallel scheduling, automatic node retries, durable `RUNNING` execution leases, `LLM`, `MCP_TOOL`, and `WAITING_FOR_APPROVAL` pause/resume remain deferred to Phase 3B+.
- **Authentication & HTTP Workflows API**: No user sessions, JWT guards, REST workflow/execution controllers, or SSE endpoints exist in `apps/api` yet.
- **Frontend Canvas**: `apps/web` serves the static foundation page and does not yet call `apps/api`.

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
6. **Minimal Deterministic Execution Runtime Slice (Phase 3A, `@flowforge/worker/runtime`)**: `DeterministicWorkflowRunner` executes strictly linear published `INPUT -> TRANSFORM -> OUTPUT` workflows against live PostgreSQL. C4A `ExecutionLifecycleRepository.startExecution` (`PENDING -> RUNNING`) acts as the atomic admission gate; the single winning worker loads the pinned `WorkflowVersion.definition`, validates readiness via `@flowforge/workflow-core`, computes bounded deterministic node outputs outside database transactions (`InputNodeExecutor`, declarative `TransformNodeExecutor`, `OutputNodeExecutor`), persists per-node C4B checkpoints and `ExecutionEvent` history in short transactions, and finalizes `Execution.status = COMPLETED` with the actual `OUTPUT` payload. Durable `RUNNING` execution leases, crash recovery, retries, conditional branching, parallel DAG scheduling, and BullMQ/Redis dispatch remain deferred to Phase 3B+.
7. **Ephemeral Event Transport**: A lightweight background publisher relays committed `OutboxEvent` records to Redis Pub/Sub. Redis Pub/Sub acts strictly as an ephemeral, fire-and-forget transport for live UI broadcast; it is NOT a durable queue (durable queuing is handled separately by BullMQ backed by Redis data structures).
8. **Frontend Delivery via SSE**: The NestJS API subscribes to Redis Pub/Sub channels and streams events to clients over Server-Sent Events (SSE).
9. **Replay & Catch-Up**: If an SSE connection drops or Redis Pub/Sub messages are lost during network partitions, client reconnect logic requests historical events directly from PostgreSQL (`GET /api/v1/executions/:id/events?since=<timestamp>`), ensuring reliable event recovery without relying on pub/sub persistence.

### 8.3 Retry & Error Classification

- **Transient Failures** (HTTP 429 rate limits, HTTP 503 service unavailable, socket timeouts): Retried automatically using exponential backoff with jitter.
- **Terminal Failures** (Zod schema validation mismatch, HTTP 401/403 permission denied, malformed prompt): Mark the node as `FAILED` immediately without retry.

---

## 9. Security Architecture

### 9.1 Authentication & Workspace Scoping

- User sessions are authenticated using secure HTTP-only session cookies / JWTs.
- Every API endpoint verifies that the authenticated user possesses valid `WorkspaceMember` authorization before reading or modifying workflows or executions.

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
