# FlowForge AI — Implementation & Development Plan

**Document Version**: 1.0.0  
**Status**: APPROVED BASELINE  
**Milestone**: 1F-B2  
**Target Horizon**: Phase 1 through Phase 4

---

## 1. Project Goal

FlowForge AI is a visual, durable AI workflow orchestration platform designed for technical developers and engineering teams. It provides deterministic Directed Acyclic Graph (DAG) validation, asynchronous execution runtimes, Model Context Protocol (MCP) integrations, human-in-the-loop approval gates, and immutable workflow versioning.

The platform's flagship demonstration use case is **GitHub Pull Request Review Automation**:

1. Ingest pull request metadata and changed file diffs.
2. Perform multi-aspect LLM analysis (security, logic, code quality).
3. Evaluate conditional branching based on findings.
4. Pause for human authorization prior to mutating external repositories.
5. Publish review summaries to GitHub via an MCP tool.
6. Persist execution history with node-level observability.

---

## 2. Working Principles

All development on FlowForge AI strictly follows these nine engineering principles:

1. **Small, Independently Reviewable Chunks**: Every milestone is scoped to a single cohesive deliverable with explicit verification criteria.
2. **Inspect Before Modifying**: Never assume runtime versions, dependency manifests, or existing code structure without inspecting disk state first.
3. **Modular Code Without Speculative Abstractions**: Avoid premature generalizations, generic utility wrappers, or unused mock frameworks.
4. **Verify Before Advancing**: A milestone is incomplete until verified through positive tests, negative error-propagation tests, clean-build checks, and regression suites.
5. **Preserve Architectural Boundaries**: Applications (`apps/`) must never import private source files from sibling applications. Shared logic must reside in public workspace packages (`packages/`).
6. **No Fake Claims**: Never report unimplemented functionality, unconfigured queues, or unverified remote CI runs as complete.
7. **Developer Controls Commits & Infrastructure**: Antigravity agents execute code changes and local verification; the human developer creates Git commits, manages branches, and provisions external credentials.
8. **Architectural Changes Require Explicit Review**: Modifying the approved tech stack or introducing new shared packages requires formal review and ADR documentation.
9. **Defensible Reliability Over False Promises**: At-least-once execution and idempotency checkpoints are engineered realistically; external side effects cannot be guaranteed exactly-once without third-party idempotency support.

---

## 3. Phase 1 — Engineering Foundation (Current Phase)

Phase 1 establishes the verified monorepo foundation, applications, shared contracts, testing infrastructure, and architectural governance.

### 3.1 Phase 1 Milestone Table

| Milestone | Subject                           | Deliverables                                                                                                                   | Verification State                                                     | Status                             |
| --------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- | ---------------------------------- |
| **1A**    | Repository & Monorepo Foundation  | pnpm 12 workspaces, Turborepo, `.nvmrc` (Node 26), `.editorconfig`, `.gitignore`                                               | Local verification of `pnpm install` and Turbo task pipeline           | **COMPLETED**                      |
| **1B**    | TypeScript & Code-Quality Tooling | `tsconfig.base.json`, ESLint 10 flat config (`eslint.config.mjs`), Prettier (`.prettierrc.json`)                               | `format:check`, `lint:root`, root quality scripts                      | **COMPLETED**                      |
| **1C-A**  | Next.js Frontend Scaffold         | `apps/web` (Next.js 16.4.5, React 19.3.1, App Router, static home)                                                             | Turbopack production build, TypeScript check, ESLint                   | **COMPLETED**                      |
| **1C-B**  | NestJS Backend API Scaffold       | `apps/api` (NestJS 12.3.2, NodeNext ESM, port 4000, `GET /api/v1/health`)                                                      | Production build, HTTP 200 health probe, HTTP 404 routes               | **COMPLETED**                      |
| **1C-C**  | Standalone Worker Scaffold        | `apps/worker` (Node.js 26 standalone ESM runtime process scaffold)                                                             | TypeScript build, production start smoke check                         | **COMPLETED**                      |
| **1D**    | Shared Contracts Package          | `packages/contracts` (`@flowforge/contracts@0.1.0`, `HealthResponse`)                                                          | Linked via `workspace:*`, Turbo upstream build dependency (`^build`)   | **COMPLETED**                      |
| **1E-A**  | NestJS API Automated Tests        | Vitest 5, `unplugin-swc` decorator metadata, Supertest e2e suite                                                               | DI parameter resolution test, HTTP e2e routes, negative test           | **COMPLETED**                      |
| **1E-B1** | Worker Process Testing            | Vitest 5, `child_process.execFile` process smoke test on `dist/main.js`                                                        | Process startup assertion, stdout check, timeout guard, negative test  | **COMPLETED**                      |
| **1E-B2** | Shared Contract Type Tests        | Compile-time type assertions via `tsc --noEmit -p tsconfig.test.json`                                                          | 5 positive & negative constraints verified via `@ts-expect-error`      | **COMPLETED**                      |
| **1E-C**  | Testing Infrastructure Audit      | Full audit of lockfile, boundaries, clean-build reproducibility                                                                | Frozen lockfile install, cold build/test runs, 0 test files in `dist/` | **COMPLETED**                      |
| **1F-A**  | PRD & Architecture Documentation  | Authoritative [`PRD.md`](./PRD.md) and [`ARCHITECTURE.md`](./ARCHITECTURE.md)                                                  | Verified against code manifests; 0 regressions                         | **COMPLETED**                      |
| **1F-B1** | Technical Decisions & ADRs        | [`TECHNICAL_DECISIONS.md`](./TECHNICAL_DECISIONS.md), 4 foundational ADRs in `docs/adr/`                                       | All relative links verified; architectural consistency adjusted        | **COMPLETED**                      |
| **1F-B2** | Development Plan & Progress Logs  | [`DEVELOPMENT_PLAN.md`](./DEVELOPMENT_PLAN.md), [`DEVELOPMENT_LOG.md`](./DEVELOPMENT_LOG.md), [`CHANGELOG.md`](./CHANGELOG.md) | Verified against repository history and governance hierarchy           | **COMPLETED**                      |
| **1G**    | GitHub Actions CI Pipeline        | [`.github/workflows/ci.yml`](./.github/workflows/ci.yml) (quality-and-tests pipeline under Node 26 & pnpm 12)                  | Local verification passed; remote CI run pending first push            | **COMPLETED** (Local Verification) |
| **1H**    | Phase 1 Verification & Commit     | Full regression check, clean git status review, manual developer commit                                                        | Final Phase 1 sign-off; single clean commit created manually           | **NOT STARTED**                    |

### 3.2 Phase 1 Exit Criteria

Before Phase 1 is marked finished and Phase 2 begins, the following gates must be met:

1. `pnpm install --frozen-lockfile` runs with zero warnings or lockfile diffs.
2. `pnpm run format:check`, `pnpm run lint:root`, `pnpm run lint`, `pnpm run typecheck`, and `pnpm run test` all pass with exit code `0`.
3. Cold clean-builds (deleting `dist/` across all projects) compile and test without errors.
4. Production build outputs (`dist/`, `.next/`) contain zero test specifications.
5. GitHub Actions workflow definition is in place and syntax-checked locally.
6. Documentation links (`PRD.md`, `ARCHITECTURE.md`, `TECHNICAL_DECISIONS.md`, ADRs, plan, log, changelog) resolve cleanly.
7. Human developer reviews all staged and unstaged work, verifies integrity, and manually executes the Phase 1 Git commit.

_Note on Remote CI_: Local Phase 1 completion verifies that the workflow file is syntactically valid and matches local scripts. Actual GitHub Actions remote execution will be confirmed upon the first repository push.

---

## 4. Future Implementation Roadmap (Phases 2–4)

```mermaid
flowchart TD
    subgraph Phase1["Phase 1: Foundation (Current)"]
        P1_Mono["Monorepo & Apps Scaffold"] --> P1_Test["Automated Testing Suite"]
        P1_Test --> P1_Docs["PRD, Architecture, ADRs, Plans"]
        P1_Docs --> P1_CI["GitHub Actions CI (1G)"]
        P1_CI --> P1_Commit["Phase 1 Manual Commit (1H)"]
    end

    subgraph Phase2["Phase 2: Domain & Persistence"]
        P2_Schemas["Runtime Schemas (Zod)"] --> P2_GraphCore["Graph Core & DAG Validation"]
        P2_GraphCore --> P2_DB["PostgreSQL & Prisma Setup"]
        P2_DB --> P2_Models["Domain Models & Migrations"]
        P2_Models --> P2_Auth["Auth & Workspace Authorization"]
        P2_Auth --> P2_CRUD["Workflow Draft CRUD"]
        P2_CRUD --> P2_Version["Immutable Versioning Engine"]
        P2_Version --> P2_DBTests["Persistence Integration Tests"]
    end

    subgraph Phase3["Phase 3: Durable Execution & AI"]
        P3_Queue["Redis & BullMQ Queue Setup"] --> P3_Worker["Worker Queue Consumer"]
        P3_Worker --> P3_FSM["Execution State Machine"]
        P3_FSM --> P3_Outbox["Transactional Outbox & SSE"]
        P3_Outbox --> P3_Idempotency["Checkpoints & Idempotency"]
        P3_Idempotency --> P3_LLM["LLM Integration (Zod Outputs)"]
        P3_LLM --> P3_MCP["MCP Tool Gateway (GitHub Tool)"]
        P3_MCP --> P3_Approval["Human Approval Gate (Pause/Resume)"]
        P3_Approval --> P3_Failover["Worker Crash Recovery Tests"]
    end

    subgraph Phase4["Phase 4: Visual Canvas, Demo & Hardening"]
        P4_Canvas["React Flow Visual Canvas"] --> P4_Nodes["Node Configuration Panels"]
        P4_Nodes --> P4_LiveExec["Live Execution Monitoring (SSE)"]
        P4_LiveExec --> P4_ApprovalUI["In-App Approval Decision UI"]
        P4_ApprovalUI --> P4_Demo["Flagship GitHub PR Review Demo"]
        P4_Demo --> P4_Docker["Docker Multi-Stage Containerization"]
        P4_Docker --> P4_Hardening["Security Audit & Final Polish"]
    end

    P1_Commit --> P2_Schemas
    P2_DBTests --> P3_Queue
    P3_Failover --> P4_Canvas
```

---

## 5. Phase 2 — Domain & Persistence Foundation

**Objective**: Establish runtime schema validation, pure workflow graph algorithms (cycle detection, topological sort), relational database persistence with PostgreSQL and Prisma, workspace-scoped authorization, and immutable workflow publishing.

### Workstream Breakdown:

1. **Runtime Validation Schemas (`packages/contracts`)**:
   - **Milestone 2A-A (Completed)**: Basic workflow graph contracts and Zod 4 runtime schemas (`WorkflowNodeTypeSchema`, `WorkflowNodeSchema`, `WorkflowEdgeSchema`, `WorkflowGraphSchema`, `WorkflowIdentifierSchema`) with Vitest runtime testing. Strict structural validation enforced with zero mutation of valid identifiers.
   - **Milestone 2A-B (Completed)**: Typed, node-specific configuration schemas for approved V1 node kinds:
     - **Milestone 2A-B1a (Completed)**: Standalone `InputNodeConfigSchema`, `InputFieldDefinitionSchema`, and `InputFieldTypeSchema` in `@flowforge/contracts` with strict default-value type compatibility, zero-field INPUT support, and draft compatibility tests.
     - **Milestone 2A-B1b (Completed)**: Reusable value bindings (`LiteralBindingSchema`, `InputValueReferenceSchema`, `NodeOutputValueReferenceSchema`, `ValueBindingSchema`) and `OutputNodeConfigSchema` with bounded property-path segment arrays, draft backward compatibility, and 49 runtime tests.
     - **Milestone 2A-B1c (Completed)**: Declarative `TransformNodeConfigSchema` with 4 approved V1 operations (`json_pick`, `json_set`, `template_string`, `math_op`), static template segment arrays, finite arithmetic validation, draft backward compatibility, and 43 runtime tests.
     - **Milestone 2A-B2a (Completed)**: `ConditionNodeConfigSchema` (binary & unary operators), `ConditionOutcomeSchema` ('TRUE' | 'FALSE'), and explicit edge condition outcome metadata on `WorkflowEdgeSchema` (strictly rejecting explicit `undefined`), with 45 runtime tests.
     - **Milestone 2A-B2b (Completed)**: Provider-agnostic `LlmNodeConfigSchema`, string-only `LlmPromptLiteralBindingSchema`, `LlmPromptBindingSchema`, optional generation parameters (`systemInstruction`, `temperature`, `maxTokens`, `responseFormat`), and strict rejection of credential fields, with 50 runtime tests.
     - **Milestone 2A-B2c (Completed)**: Framework-independent `McpToolNodeConfigSchema` with workspace-scoped `integrationRef`, `toolName`, `arguments` (`Record<string, ValueBinding>`, max 50 entries), optional `timeoutMs` (500–300,000 ms), and strict security boundaries, with 51 runtime tests.
     - **Milestone 2A-B2d (Completed)**: Human `ApprovalNodeConfigSchema` with explicit role policy (`ApproverRoleSchema`: `'OWNER' | 'ADMIN' | 'MEMBER'`), bounded timeout (1–10,080 minutes), explicit timeout actions (`'REJECT' | 'EXPIRE'`), and strict rejection of self-authorization bypasses, with 45 runtime tests.
     - **Milestone 2A-B3a (Completed)**: Typed workflow node composition and Zod 4 discriminated union (`ConfiguredWorkflowNodeSchema`, `ConfiguredWorkflowNode`) uniting all seven fully configured node variants, strict type narrowing, JSON serializability consistency across schemas (rejecting explicit `undefined`), preservation of draft compatibility (`WorkflowNodeSchema` still accepts `{ config: {} }`), and 43 runtime Vitest tests.
     - **Milestone 2A-B3b (Completed)**: Workflow-level node configuration validation and editor-ready diagnostics (`validateNodeConfig`, `validateWorkflowNodeConfigs`, `formatValidationPath`) collecting all configuration issues across draft graphs without short-circuiting, preserving exact node IDs, indices, and structured error paths, with 47 runtime tests. (Phase 2A Complete).
   - _Deliverables_: Exported schemas, validator functions, and inferred types in `@flowforge/contracts`.
2. **Workflow Graph Core (`packages/workflow-core`)**:
   - **Milestone 2B-A (Completed)**: Graph Integrity and Deterministic Topological Ordering. Created standalone, framework-independent `@flowforge/workflow-core` package. Implemented `analyzeWorkflowGraph`, staged integrity validation (exact ID uniqueness for nodes and edges, edge referential integrity, cycle detection via Kahn's algorithm), and deterministic topological sorting with $O((V + E) \log V)$ lexicographic tie-breaking using an internal zero-dependency binary min-heap. Preserved draft compatibility (`{ config: {} }`), immutability, and decoupled from publishability and branch semantics. 50 runtime tests.
   - **Milestone 2B-B (Completed)**: CONDITION Branch Integrity and Static Graph Reachability. Implemented `validateWorkflowGraphSemantics` providing staged integrity-first gating, at-least-one INPUT and OUTPUT node requirements, strict CONDITION branching (exactly one TRUE and one FALSE edge), non-CONDITION edge outcome prohibition, and forward/reverse static reachability traversals with BFS in $\mathcal{O}(V + E)$. 53 runtime tests (103 total tests in `@flowforge/workflow-core`).
   - **Milestone 2B-C1 (Completed)**: Static Node-Output Reference Integrity and DAG Ancestry. Implemented `validateWorkflowNodeOutputReferences` in `@flowforge/workflow-core` providing staged integrity-first gating, configuration prerequisite validation, typed extraction across all seven node kinds without recursive JSON scanning, and strict reverse DAG ancestry verification via reverse BFS. 49 runtime tests (152 total tests in `@flowforge/workflow-core`).
   - **Milestone 2B-C2 (Completed)**: INPUT Field Reference Scope and Static Validation. Implemented `validateWorkflowInputReferences` in `@flowforge/workflow-core` providing staged integrity-first gating, configuration prerequisite validation, unified workflow-level INPUT field namespace indexing, exact case-sensitive field resolution, and missing/ambiguous field diagnostics. 63 runtime tests (215 total tests in `@flowforge/workflow-core`).
   - **Milestone 2B-D1 (Completed)**: INPUT/OUTPUT Entry and Terminal Topology Validation. Implemented `validateWorkflowEntryExitTopology` in `@flowforge/workflow-core`. Reuses `validateWorkflowGraphSemantics(graph)` as a staged prerequisite (preserving integrity and semantics diagnostics without modifying `validateWorkflowGraphSemantics`). Enforces zero-indegree entry topology on `INPUT` nodes (`INPUT_HAS_INCOMING_EDGE`) and zero-outdegree terminal topology on `OUTPUT` nodes (`OUTPUT_HAS_OUTGOING_EDGE`). Supports multiple inputs/outputs, handles compound violations, and preserves topological ordering on success. 47 runtime tests (262 total tests in `@flowforge/workflow-core`).
   - **Milestone 2B-D2 (Completed)**: Branch-Conditioned Node-Output Path Coverage Analysis. Implemented `analyzeWorkflowNodeOutputPathCoverage` in `@flowforge/workflow-core`. Reuses `validateWorkflowEntryExitTopology` and `validateWorkflowNodeOutputReferences` as staged prerequisites. Computes advisory static path-dominance findings (`NODE_OUTPUT_REFERENCE_NOT_ON_ALL_INPUT_PATHS`) via producer-exclusion forward BFS reachability ($O(V + E + R + P(V + E))$), distinguishing control-flow branching risks from hard publishability errors. Supports multiple INPUT roots and complex branch merges. 60 runtime tests (322 total tests in `@flowforge/workflow-core`).
   - **Milestone 2B-E (Completed)**: Unified Static Workflow Publish-Readiness Assessment. Implemented `validateWorkflowPublishReadiness` in `@flowforge/workflow-core`. Orchestrates the 5-stage validation pipeline: Stage 1 structural schema parsing on untrusted unknown inputs via `WorkflowGraphSchema.safeParse(input)`, Stage 2 graph integrity, semantics, and entry/terminal topology via `validateWorkflowEntryExitTopology`, Stage 3 node configuration validation via `validateWorkflowNodeConfigs`, Stage 4 static reference validation combining `validateWorkflowNodeOutputReferences` and `validateWorkflowInputReferences` without early-halting, and Stage 5 static path coverage advisories via `analyzeWorkflowNodeOutputPathCoverage`. Emits discriminated statuses (`blocked`, `checks_passed_with_advisories`, `checks_passed`) with stage-tagged blocking issues and non-blocking advisories. Decoupled from database persistence, authorization, and runtime execution. 67 runtime tests (389 total tests in `@flowforge/workflow-core`, 834 monorepo total). (Phase 2B Complete).
   - _Deliverable_: `@flowforge/workflow-core` with 100% unit test coverage across 7 test files (389 passing tests).
3. **Database & Persistence (`packages/database`)**:
   - **Milestone 2C-A (Completed)**: PostgreSQL Database Package Foundation and Prisma Domain Schema. Created standalone `@flowforge/database` package with NodeNext ESM configuration and Turborepo workspace integration. Configured Prisma 7 toolchain (`prisma@7.9.1`, `@prisma/client@7.9.1`, `@prisma/adapter-pg@7.9.1`, `pg@8.16.3`) with provider-only datasource in `prisma/schema.prisma` and dynamic configuration in `prisma.config.ts` enabling offline schema validation and client generation without requiring `DATABASE_URL`. Defined 10 reviewed domain models (`User`, `Workspace`, `WorkspaceMember`, `Workflow`, `WorkflowVersion`, `Execution`, `NodeExecution`, `ExecutionEvent`, `ApprovalRequest`, `OutboxEvent`) and 5 enums (`WorkspaceRole`, `ExecutionStatus`, `NodeExecutionStatus`, `ApprovalStatus`, `OutboxStatus`). Established referential constraints including cascading workspace deletions, immutable published version protection (`onDelete: Restrict` on `Execution -> WorkflowVersion`), unique constraints (`[workspaceId, userId]`, `[workflowId, versionNumber]`, `[executionId, nodeId]`, `[aggregateType, aggregateId]`), and search indexes. Implemented typed client factory `createPrismaClient(options)` with zero-connection import safety and sanitized error handling. 13 Vitest unit tests (847 total tests in monorepo).
   - **Milestone 2C-B (Completed)**: Initial PostgreSQL Migration, Disposable Database Harness, and Live Integration Tests. Generated, reviewed, and applied initial Prisma migration (`20261110151711_init`) creating all 10 domain models and 5 native PostgreSQL enums. Established root Docker Compose harness with `postgres:17-alpine` bound to loopback `127.0.0.1:5432:5432` and automated dual-database provisioning (`flowforge_dev`, `flowforge_test`). Implemented strict test database safety guard (`assertTestDatabaseUrl`, `getTestDatabaseUrl`, `verifyLiveTestDatabaseIdentity`) requiring `FLOWFORGE_TEST_DATABASE_URL` and exact database `flowforge_test`. Implemented comprehensive live integration test suite (`packages/database/test/integration/live-schema.spec.ts`) covering composite unique constraints, restrictive referential retention (`onDelete: Restrict`), child runtime cascading (`onDelete: Cascade`), reviewer audit preservation (`onDelete: SetNull`), transactional outbox polling indexes, and complex JSONB payload round-tripping across 12 live test cases with zero database dependencies in offline unit tests. Integrated PostgreSQL service container and migration deployment in CI (`.github/workflows/ci.yml`). 41 offline database unit tests passing (875 monorepo offline baseline).
   - **Milestone 2C-C1 (Completed)**: Tenant-Safe Repository Foundation and Workspace Access Enforcement. Implemented `WorkspaceRepository`, `WorkflowRepository`, centralized role permission policy (`WORKSPACE_PERMISSION_MATRIX`), bounded cursor pagination (`DEFAULT_PAGE_LIMIT = 20`, `MAX_PAGE_LIMIT = 100`), structural draft validation via `@flowforge/contracts` (`WorkflowGraphSchema` supporting `Prisma.DbNull` SQL NULL and incomplete drafts), atomic workspace-scoped conditional updates, and sanitized repository error contracts (`AccessDeniedError`, `ResourceNotFoundError`, `ValidationFailedError`, `ConflictError`). Verified with 63 offline database unit tests (897 monorepo offline tests) and 31 live PostgreSQL 17 integration tests (12 schema + 19 tenant repository tests) across two consecutive runs.
   - **Milestone 2C-C2 (Completed)**: Transactional Workflow Publishing and Immutable Workflow Versions. Implemented `WorkflowPublicationRepository` (`publishWorkflow`, `listPublishedVersions`, `getPublishedVersion`, `getLatestPublishedVersion`), activated `workflow:publish` (`OWNER`/`ADMIN` allow, `MEMBER` deny), integrated Phase 2B `validateWorkflowPublishReadiness` gating preserving sanitized blocking diagnostics and non-blocking advisories, implemented canonical detached JSON snapshot normalization (`canonicalizeWorkflowGraphSnapshot`), duplicate-publish suppression (`reused_latest` vs `created`), and transactional `SELECT ... FOR UPDATE` row locking on parent `Workflow` rows for race-safe sequential version numbering. Verified with 70 offline database unit tests (904 monorepo offline tests) and 41 live PostgreSQL 17 integration tests (12 schema + 19 tenant repository + 10 publication/concurrency tests) across two consecutive runs.
   - **Milestone 2C-C3A (Completed)**: Tenant-Safe Execution Persistence and Atomic Transactional Outbox Creation. Activated `execution:read` (`OWNER`/`ADMIN`/`MEMBER`) and `execution:start` (`OWNER`/`ADMIN`), implemented transactional `OutboxEvent` creation (`EXECUTION_REQUESTED`, `schemaVersion: 1`, `nextRetryAt: execution.createdAt`) paired atomically with `PENDING` `Execution` creation inside `ExecutionRepository.createExecutionRequest`, enforced strict `'MANUAL'` trigger validation, bounded JSON input semantics (`Prisma.DbNull` vs `Prisma.JsonNull`), mandatory non-empty `idempotencyKey` with workspace-namespaced SHA-256 hashing, fingerprint mismatch `ConflictError`, fail-closed concurrent `P2002` rollback-then-reauthorize recovery without relying on error message text, and tenant-scoped `getExecutionById` and `listExecutions`. Documented `OutboxEvent` retention window vs permanent idempotency ledger and at-least-once consumer boundaries. Verified across offline database unit tests and two consecutive live PostgreSQL 17 integration runs.
   - **Milestone 2C-C3B (Completed)**: Reliable Transactional Outbox Claiming, Delivery State Persistence, Leases, Retries, and Crash Recovery. Added purely additive Prisma migration (`20261201160707_add_outbox_lease_fields`) adding `leaseOwner`, `leaseToken`, `leaseExpiresAt`, and `OutboxEvent_status_leaseExpiresAt_idx` while preserving `20261110151711_init` and existing constraints. Implemented `OutboxDeliveryRepository` (`claimDueOutboxEvents`, `markOutboxDeliverySucceeded`, `markOutboxDeliveryFailed`, `getOutboxDeliveryState`) using PostgreSQL `FOR UPDATE SKIP LOCKED`, regenerating per-claim UUID fencing tokens (`gen_random_uuid()::text`), database-clock lease expiration checks inside final atomic SQL mutations, pure overflow-safe exponential backoff (`computeOutboxRetryDecision`), sanitized `lastError` summaries, expired-lease crash recovery bounded by `maxAttempts`, and full preservation of `Execution.status` and C3A `idempotencyKey` replay invariants. Verified across offline unit tests and two consecutive live PostgreSQL 17 integration runs including 5-client concurrency.
   - **Milestone 2C-C4A (Completed)**: Execution Lifecycle Persistence and Durable Execution Event History. Implemented `ExecutionLifecycleRepository` (`startExecution`, `completeExecution`, `failExecution`, `getExecutionLifecycleState`) and `ExecutionEventRepository` (`listExecutionEvents`, `getExecutionEvent`) with zero schema changes. Enforced centralized state machine policy (`PENDING -> RUNNING -> COMPLETED | FAILED`; deferred `PAUSED`, `WAITING_FOR_APPROVAL`, `CANCELLED`), parent `Execution` `SELECT ... FOR UPDATE` row locking with atomic monotonic `ExecutionEvent.sequence` allocation, database-clock `startedAt`/`completedAt` timestamps, validated output JSON (`Prisma.DbNull` vs `Prisma.JsonNull`), sanitized failure payloads, tenant-safe event pagination rejecting cross-tenant/cross-execution cursors, and preservation of `WorkflowVersion`, `OutboxEvent`, and C3A idempotency. Verified across offline unit tests and two consecutive live PostgreSQL 17 integration runs.
   - **Milestone 2C-C4B (Completed)**: Durable NodeExecution Checkpoints, Attempt Lifecycle and Concurrency-Safe Node History. Implemented `NodeExecutionRepository` (`startNodeAttempt`, `completeNodeAttempt`, `failNodeAttempt`, `beginNextNodeAttempt`, `getNodeExecutionCheckpoint`, `listNodeExecutionCheckpoints`), centralized transition policy (`PERMITTED_NODE_EXECUTION_TRANSITIONS`, `NodeExecutionConflictError`), published `WorkflowVersion.definition` node validation, strict **Execution → NodeExecution → ExecutionEvent** lock ordering sharing `appendExecutionEventTx`, `expectedAttempt` stale-attempt fencing, bounded JSON/sanitized error contracts, and tenant-safe checkpoint reads (plus optional `nodeId` filtering on `ExecutionEventRepository.listExecutionEvents`) with zero schema changes. Verified with offline unit tests and two consecutive live PostgreSQL 17 integration runs including 5-client concurrency.
   - **Milestone 2C-C4C (Completed)**: Secure ApprovalRequest Persistence, Authorized Human Decisions, Atomic Audit History and Concurrency Safety. Added additive migration `20261202154500_add_approval_request_attempt` (`nodeAttempt` + `@@unique([nodeExecutionId, nodeAttempt])`), `approval:read` and `approval:decide` (`OWNER`/`ADMIN`) permissions, `ApprovalRepository` (`createApprovalRequest`, `approveRequest`, `rejectRequest`, `getApprovalRequest`, `listApprovalRequests`, `listExecutionApprovals`), `PERMITTED_APPROVAL_TRANSITIONS` (`PENDING -> APPROVED | REJECTED`), published `APPROVAL` gate & `policy.roles` validation, non-bypassable `assignedToUserId` enforcement, DB-clock expiration checks, strict **Execution → NodeExecution → ApprovalRequest → ExecutionEvent** row locking, sanitized decision metadata, and shared-sequence `APPROVAL_*` audit events while keeping automatic workflow pause/resume and background expiry deferred to Phase 3. Verified across offline unit tests and two consecutive live PostgreSQL 17 integration runs.
   - _Deliverable_: `@flowforge/database` exporting typed client, models, and enums.
4. **Authentication & Functional Backend APIs (`apps/api`)**:
   - **Milestone 3B-A (Completed)**: Implemented `apps/api` credential authentication (`/api/v1/auth/register`, `login`, `refresh`, `logout`, `me`), additive `AuthSession` + nullable `User.passwordHash` migration (`20261211064029_add_user_password_and_auth_sessions`), `AuthRepository`, Argon2id hashing, strict `HS256` JWT validation + `JwtAuthGuard` / `@CurrentActor()`, atomic refresh-token rotation and family reuse revocation, `Origin`/CORS protection, sanitized error filter, and process-local `@nestjs/throttler` protection.
   - **Milestone 3B-B (Completed)**: Implemented authenticated, tenant-safe workspace (`/api/v1/workspaces`), workflow draft CRUD (`/api/v1/workspaces/:workspaceId/workflows`), transactional publishing and immutable version reads (`/publish`, `/versions`), and execution request + history (`/executions`, `/executions/:executionId/events`) REST APIs backed strictly by `@flowforge/database` repositories and `@flowforge/contracts` Zod schemas (`WorkspaceRepository.createWorkspace`, `WorkflowRepository.updateWorkflowDraft`, `Idempotency-Key` execution deduplication returning `202 Accepted` with `PENDING` `Execution` + atomic `OutboxEvent`).
   - **Deferred (Phase 3C+ & Phase 4)**: Workspace invitations/member management, SSE execution streaming, approval HTTP endpoints, password reset email, verification, OAuth/SSO, MFA, and distributed rate limiting.
5. **Workflow Draft CRUD & Immutable Publishing (`apps/api`)**:
   - Covered in Milestone 3B-B above (`POST/GET/PATCH /api/v1/workspaces/:workspaceId/workflows*`, `/publish`, `/versions*`).
   - _Deliverable_: `WorkspacesModule`, `WorkflowsModule`, and `ExecutionsModule` in `apps/api`.
6. **Persistence Integration Tests**:
   - Automated tests running against test database instances verifying relational constraints and version freezing.

### Phase 2 Acceptance Criteria:

- Cyclic workflow graphs are rejected with specific cycle paths identified in the error payload.
- Saving a draft does not alter previously published versions.
- Publishing creates an immutable `WorkflowVersion` row; subsequent executions reference this snapshot.
- All database operations are covered by automated integration tests.

---

## 6. Phase 3 — Durable Execution & AI Integration

**Objective**: Build the asynchronous, fault-tolerant execution engine powered by Redis and BullMQ, integrate LLMs and Model Context Protocol (MCP) tools, and implement the transactional outbox with real-time SSE streaming.

### Workstream Breakdown:

1. **Distributed Queue & Outbox Infrastructure (`apps/api`, `apps/worker`, `packages/database`)**:
   - **API Execution Initiation (Completed, Phase 3B-B)**: `POST /api/v1/workspaces/:workspaceId/workflows/:workflowId/executions` persists `Execution (PENDING)` and `OutboxEvent (PENDING)` atomically (HTTP `202`) without direct Redis coupling.
   - **Milestone 3D-A (Completed)**: Implemented Redis `7.4` (`noeviction`) Compose/CI infrastructure, `ExecutionOutboxRelay` polling `EXECUTION_REQUESTED` outbox rows (`FOR UPDATE SKIP LOCKED`), BullMQ `ExecutionQueueWorker` dispatching to `DeterministicWorkflowRunner` with authoritative DB reloads, additive execution lease migration (`20261219000000_add_execution_lease_fields`), crashed `RUNNING` lease recovery (`EXECUTION_LEASE_RECLAIMED`) with checkpoint reuse, `GET .../executions/:executionId/nodes`, and bounded execution UI polling.
2. **Worker Execution Engine (`apps/worker`)**:
   - **Milestone 3A (Completed)**: Minimal Deterministic Linear Workflow Runtime (`@flowforge/worker/runtime`). Implemented `DeterministicWorkflowRunner` (non-mutating preflight graph check prior to `PENDING -> RUNNING` admission), `planPhase3ALinearWorkflow` (reusing `validateWorkflowPublishReadiness` and enforcing linear `INPUT -> TRANSFORM -> OUTPUT`), `NodeExecutor` contract (`InputNodeExecutor` rejecting `null`/non-object input when fields are declared, declarative `TransformNodeExecutor`, `OutputNodeExecutor`, `NodeExecutorRegistry`), execution-local value map & path resolution (`ValueReference`: `input`, `node_output`), short-transaction C4A/C4B lifecycle/checkpoint persistence outside pure compute, atomic C4A duplicate-run admission control, guarded local CLI demo (`pnpm --filter @flowforge/worker demo` + `demo:cleanup` strictly scoped to `flowforge_dev`), typed `WorkflowRuntimeError` hierarchy, offline unit tests, and end-to-end PostgreSQL 17 integration tests integrated into CI.
   - **Milestone 3D-B (Completed — Offline, Double Live DB/Redis, Deterministic E2E & Real Gemini 3.8 Flash Cross-Process E2E Verified)**: Integrated official `@google/genai@3.11.1` Interactions API adapter (`store: false`, `automatic_continuation: false`, `retries: { strategy: 'none' }`, `maxRetries: 0`), tightened `LlmNodeConfigSchema` to Gemini-only with worker-owned `GEMINI_MODEL`/`GEMINI_API_KEY`, added additive `LlmInvocation` ledger (`20261219120000_add_llm_invocation_ledger`) enforcing lease-fenced single-invocation recovery & `OUTCOME_UNKNOWN` ambiguity handling, extended linear planner to `INPUT -> LLM -> OUTPUT` and `INPUT -> TRANSFORM -> LLM -> OUTPUT`, added frontend Gemini LLM editor & safe plain-text response/token usage UI, and verified opt-in cross-process live E2E (`verify-live-llm-e2e.mjs`) end-to-end against real `gemini-3.8-flash`.
   - **Phase 3D-C+ (Upcoming)**: General DAG topological/parallel execution, `CONDITION` branching, join synchronization, configurable per-node retries, MCP tool executors, and `WAITING_FOR_APPROVAL` pause/resume.
3. **Durable Checkpoints & Idempotency**:
   - Persist node execution states (`PENDING`, `RUNNING`, `COMPLETED`, `SKIPPED`, `FAILED`) to PostgreSQL immediately upon node completion.
   - Enforce idempotency keys (`executionId:nodeId:attempt`) to skip already completed nodes upon job re-delivery.
   - Implement retry policies (exponential backoff with jitter for transient errors).
4. **Transactional Outbox & SSE Streaming (`apps/api`, `apps/worker`)**:
   - Commit state changes and `OutboxEvent` records within single PostgreSQL transactions.
   - Implement an outbox publisher relaying events to Redis Pub/Sub.
   - Expose `GET /api/v1/executions/:id/events` (Server-Sent Events) in the API with catch-up replay support from PostgreSQL.
5. **AI & MCP Tool Gateway (`apps/worker`)**:
   - Integrate LLM client providers (Gemini, Anthropic, OpenAI) with structured output validation via Zod.
   - Integrate official Model Context Protocol (MCP) TypeScript SDK v2 to discover and invoke tools.
   - Implement the GitHub MCP tool integration (fetch PR diffs, create review comments).
6. **Human-in-the-Loop Approval Gate**:
   - When an `APPROVAL` node is reached, transition execution to `WAITING_FOR_APPROVAL` and suspend worker evaluation.
   - Implement `POST /api/v1/approvals/:id/decision` (`APPROVE` or `REJECT`), resuming or terminating worker execution.
7. **Crash Recovery & Fault Tolerance Tests**:
   - Automated integration tests simulating worker process termination during node execution, verifying that re-delivered jobs resume without re-running completed nodes.

### Phase 3 Acceptance Criteria:

- Execution requests return HTTP 202 within $< 100\text{ms}$; execution proceeds asynchronously on the worker.
- Worker process crash during execution resumes from the last uncompleted node checkpoint upon worker revival.
- Events emitted by the worker are delivered to connected SSE clients in $< 250\text{ms}$.
- Approval nodes halt execution progress until explicit human authorization is received.
- External side-effect limitations are handled via response ID recording and approval gating.

---

## 7. Phase 3C UI Foundation & Phase 4 — Full Visual Canvas, Demo & Hardening

**Predecessor Delivery — Milestone 3C (Completed)**: Delivered functional Next.js product interface (`apps/web`) integrated with `apps/api` (`/api/v1`), `@flowforge/contracts`, and `@flowforge/workflow-core`: credential auth with in-memory access JWT + `HttpOnly` refresh cookie restoration, multi-workspace selector & creation, live workspace overview dashboard, workflow creation, modular SVG+HTML visual graph editor (`INPUT`, declarative `TRANSFORM`, and `OUTPUT` nodes with live publish-readiness diagnostics), transactional publish & immutable version snapshot inspector, and `Idempotency-Key` HTTP `202` execution launch & event timeline viewer (honestly rendering `PENDING` awaiting-outbox-dispatch status).

**Phase 4 Objective**: Upgrade to full React Flow (`@xyflow/react`) support for all 7 node kinds (`CONDITION`, `LLM`, `MCP_TOOL`, `APPROVAL`), real-time SSE execution monitoring, approval UI, complete the GitHub PR Review Automation demo, containerize services with Docker, and harden for production readiness.

### Workstream Breakdown:

1. **Visual Workflow Canvas (`apps/web`)**:
   - Integrate React Flow (`@xyflow/react`) with custom node components matching V1 node types (`INPUT`, `TRANSFORM`, `CONDITION`, `LLM`, `MCP_TOOL`, `APPROVAL`, `OUTPUT`).
   - Implement drag-and-drop node placement, typed edge snapping, and draft auto-saving.
   - Implement real-time canvas validation feedback highlighting invalid nodes or cyclic edges.
2. **Execution Dashboard & SSE Monitoring (`apps/web`)**:
   - Establish SSE listener streaming live node state transitions directly onto the visual canvas.
   - Color-code nodes in real-time (`PENDING` $\rightarrow$ `RUNNING` $\rightarrow$ `COMPLETED` / `FAILED` / `WAITING_FOR_APPROVAL`).
   - Render execution metrics: node execution duration, token usage, and payload inspector drawer.
3. **Approval Decision UI (`apps/web`)**:
   - In-app modal displaying pending action, proposed tool arguments (e.g. proposed GitHub comment body), and authorization buttons.
4. **Flagship Demo: GitHub PR Review Automation**:
   - Author, publish, and execute the end-to-end pull request review workflow.
   - Verify: PR ingestion $\rightarrow$ LLM code analysis $\rightarrow$ security evaluation $\rightarrow$ review synthesis $\rightarrow$ human approval $\rightarrow$ GitHub comment publication.
5. **Containerization & Deployment Architecture**:
   - Create multi-stage production Dockerfiles for `apps/web`, `apps/api`, and `apps/worker`.
   - Provide `docker-compose.yml` orchestrating API, Worker, Web, PostgreSQL, and Redis for local staging.
6. **Security Audit & Final Hardening**:
   - Secret masking in logs, AES-256-GCM encryption verification, input sanitization, and dependency vulnerability scans (`pnpm audit`).

### Phase 4 Acceptance Criteria:

- Developers can visually build, validate, publish, execute, and monitor the GitHub PR Review workflow entirely through the web UI.
- All services boot cleanly via `docker compose up` and pass end-to-end smoke tests.
- Multi-package test suites pass across all layers.

---

### Phase 3D-B.1 Status Update (2026-12-22)

- **Execution Reliability & Authentication Hardening**: **COMPLETED** — Shared `validateWorkflowRuntimeCompatibility` in `@flowforge/workflow-core`, HTTP `422 WORKFLOW_RUNTIME_UNSUPPORTED` admission gate, atomic worker `PENDING -> FAILED` preflight rejection, hardened `OriginValidationGuard` across `register`/`login`/`refresh`/`logout` + production config lock, and frontend draft/version compatibility UI.

### Phase 3E-A Status Update (2026-12-27)

- **Document Ingestion & `pgvector` Retrieval Foundation (incl. 3E-A.1–3E-A.4)**: **COMPLETED** — Committed at `41368e8` with GitHub Actions passing, local PostgreSQL volume cut over to fresh Debian `pgvector/pgvector:1.0.0-pg17-trixie` (`flowforge_postgres_data_debian_pg17`, `datcollversion = 2.41`, `0` ICU mismatches), duplicate pending outbox events drained cleanly without re-execution, and live `FLOWFORGE_LIVE_RAG=1` `gemini-embedding-2` (`768`-dim) acceptance passed (`similarity: 0.8414`, `workspaceBHitCount: 0`, full cleanup verified).

### Phase 3E-B.1 Status Update (2026-12-27)

- **RAG Workflow Node Contracts & Static Validation**: **COMPLETED** — Added `RAG` as the 8th `WorkflowNodeType`, lifted shared retrieval bounds/defaults (`MIN_RETRIEVAL_TOP_K`, `DEFAULT_RETRIEVAL_TOP_K`, `MAX_RETRIEVAL_TOP_K`, `RETRIEVAL_MIN_SIMILARITY_MIN/MAX`) into `@flowforge/contracts` (re-exported by `@flowforge/database`), added strict `RagNodeConfigSchema` and `RagRetrievalResultSchema` (explicit empty-result semantics, zero raw embeddings/credentials/storage paths), wired `RAG` into `ConfiguredWorkflowNodeSchema`, `validateNodeConfig`/`validateWorkflowNodeConfigs`, `input-references.ts`, `node-output-references.ts`, and `validateWorkflowPublishReadiness`, while intentionally keeping `RAG` runtime-incompatible under `linear-v1` (rejected at API execution admission with HTTP `422` and worker preflight with `UnsupportedNodeOperationError`).
- **Phase 3E-B.2 Status Update (2026-12-27)**: **RAG Worker Execution Engine — COMPLETED** — Added deterministic `c."id" ASC` tie-breaker in `DocumentRetrievalRepository.searchSimilarChunks`, implemented `RagNodeExecutor` (strict query binding resolution, authoritative `context.workspaceId`, `GeminiEmbeddingProvider.embedQuery`, tenant-isolated `DocumentRetrievalRepository.searchSimilarChunks`, sanitized header-delimited bounded context assembly, cosine score normalization/validation, `RagRetrievalResultSchema` validation, secret/SQL redaction without raw `cause` leakage, and `AbortSignal` lease fencing), wired `RAG` into `linear-v1` strictly for grounded `INPUT -> RAG -> TRANSFORM -> LLM -> OUTPUT`, updated `linear-graph-planner.ts`, `DeterministicWorkflowRunner`, `execution-job-processor.ts`, and `FlowForgeWorkerService`, and verified offline + live PostgreSQL 17/pgvector suites (see Phase 3E-B.2 report).
- **Phase 3E-B.2.1 Status Update (2026-12-27)**: **RAG Runtime Hardening — COMPLETED** — Minimized BullMQ `ExecutionJobOutcome` to identifier/status/reason acknowledgements (preventing workflow outputs, RAG chunks, context, prompts, and checkpoints from entering Redis/`QueueEvents`), enforced grounded RAG data-flow validation (`UNGROUNDED_RAG_WORKFLOW`) across shared `validateWorkflowRuntimeCompatibility`, API admission, and worker preflight (handling literal and reference queries and last-write-wins `TRANSFORM` rule analysis), disabled `@google/genai` default 5-attempt `embedContent` retries (`httpOptions.retryOptions.attempts = 1`) and added bounded abort-aware in-process retries (`3` attempts, equal-jitter backoff `200ms`–`2,000ms`) for transient read-only RAG embedding/retrieval failures, enforced `RAG_RESOLVED_PROMPT_MAX_CHARS = 40,000` for grounded RAG workflows before `LlmInvocation` creation, and added real BullMQ + Redis + PostgreSQL 17 integration coverage (see Phase 3E-B.2.1 report).
- **Phase 3E-B.2.2 Status Update (2026-12-27)**: **Targeted Correctness Fixes — COMPLETED** — Replaced literal-query substring matching in `runtime-compatibility.ts` with Unicode boundary-aware matching (`[\p{L}\p{M}\p{N}_]`, surrogate-pair safe, multi-segment contiguous runs only) rejecting partial-word collisions such as `"text"` inside `"Context:"`, and tightened `RagNodeExecutor` retry classification to fail closed on unknown/untyped/permanent errors (retrying only explicitly transient embedding errors via `429`/`timeout`/`5xx`/`transientNetwork` and established Prisma/PostgreSQL/socket codes while preserving existing document-ingestion retry behavior).
- **Next Milestone — Phase 3E-B.3**: Frontend `RAG` editor node/inspector + grounded starter template, opt-in live Gemini RAG workflow E2E verification, and subsequent DAG execution work (deferred).

---

## 8. Critical Path Dependencies

```text
1. Shared Contracts (@flowforge/contracts)
   └── Required before: Workflow Core & API DTOs

2. Graph Core Engine (@flowforge/workflow-core)
   └── Required before: Design-time DAG validation & execution ordering

3. Relational Persistence (@flowforge/database)
   └── Required before: Workflow draft CRUD, immutable version snapshots, & execution state

4. Distributed Queue & Worker (Redis + BullMQ)
   └── Required before: Asynchronous execution dispatch & crash-resilient checkpoints

5. Transactional Outbox & Redis Pub/Sub
   └── Required before: Real-time Server-Sent Events (SSE) streaming to frontend

6. Model Context Protocol (MCP) Gateway
   └── Required before: External tool invocations (GitHub PR Review automation)

7. Human Approval Gate Engine
   └── Required before: Executing mutating external side effects

8. React Flow Canvas UI (@flowforge/web)
   └── Integrates all underlying services into the visual user interface
```

---

## 9. Technical Risk Matrix & Scope Controls

| Risk                                   | Architecture Impact                                                                    | Mitigation & Scope Control Strategy                                                                       |
| -------------------------------------- | -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| **External Side-Effect Duplication**   | Worker crash after remote call may duplicate actions (e.g. duplicate GitHub comments). | Mandate human approval for mutating actions; record external response IDs; document at-least-once limits. |
| **Worker Crash During LLM Call**       | Long-running LLM inferences ($> 30\text{s}$) lost if worker terminates.                | BullMQ lock heartbeat renewal; save intermediate state immediately upon receipt.                          |
| **LLM Output Schema Drift**            | Non-deterministic JSON responses break downstream nodes.                               | Enforce strict Zod parsing with automatic retry on malformed outputs.                                     |
| **Conditional Branch Join Deadlocks**  | Converging nodes waiting indefinitely for skipped branches.                            | Formalize join semantics (`wait-all-active` vs `any-active`); mark non-activated edges as skipped.        |
| **Monorepo Build Order Failures**      | Downstream apps typechecking before upstream packages emit declarations.               | Turborepo configuration enforces `"typecheck": { "dependsOn": ["^build"] }`.                              |
| **Scope Creep (Marketplace, Billing)** | Distracting from core durable execution engine and portfolio goals.                    | Explicit out-of-scope boundaries enforced; strictly focus on the GitHub PR Review flagship workflow.      |

---

_End of Implementation & Development Plan._
