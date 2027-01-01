# ForgeFlow engineering log

## Phase 4 research assistant

Built the [bounded agent](docs/handover/AGENTIC_AI_ROADMAP.md) on the Phase 3E verifier. Recovery tests cover a stored final draft following a token stop. Evidence selection keeps one passage per document before trimming. Browser checks exercise real login state, uploads, research, citation inspection, refresh, mobile layout and cancellation in demo mode. Live provider verification remains pending.

## Phase 3E checkpoint · 2026-12-31

A separate opt-in script now exercises the upload, ingestion, retrieval and grounded-answer path. The fake-provider run used real HTTP endpoints, direct worker processing and an isolated PostgreSQL instance. It verified the expected fact, source metadata, abstention, cross-workspace isolation, persisted responses and cleanup. A failed SDK dispatch blocks additional calls in the same check.

The local regression run passed 1,142 tests, including ten new safety cases. All six builds and package test typechecks passed. The existing 141 distinct real-service integration cases apply to the unchanged runtime and integration tests. The worker suite previously passed twice. [Verification details](docs/handover/TESTING_AND_SECURITY.md) distinguish local testing from real model behavior.

Real Gemini structured generation remains pending approval. Remote CI requires a pushed revision. The [agent proposal](docs/handover/AGENTIC_AI_ROADMAP.md) is planning only.

Earlier entries are historical snapshots. Their status labels, test counts, plans and original product name describe the time of each entry.

## 1. Purpose and Reporting Conventions

This engineering progress log serves as the authoritative, evidence-backed historical journal for FlowForge AI. Unlike forward-looking roadmaps ([`DEVELOPMENT_PLAN.md`](./DEVELOPMENT_PLAN.md)) or architectural designs ([`ARCHITECTURE.md`](./ARCHITECTURE.md)), this document records exclusively what has actually been implemented, verified, and discovered during development.

### Milestone Status Definitions

- **`COMPLETED`**: Deliverable implemented, validated against acceptance criteria with passing tests, and reviewed.
- **`IN PROGRESS`**: Active development or documentation underway; exit criteria not yet fully met.
- **`BLOCKED`**: Progress halted due to external dependency, technical impediment, or required architectural decision.
- **`DEFERRED`**: Milestone deliberately postponed to a later phase or cycle.
- **`NOT STARTED`**: Planned work pending completion of prerequisite milestones.

### Verification Evidence Hierarchy

To maintain technical integrity and prevent false assumptions, verification evidence is categorized explicitly. These categories are **never** treated as interchangeable:

1. **`[AGENT-LOCAL]`**: Automated tests, linting, typechecks, or builds executed locally by the AI agent within the active development shell.
2. **`[DEV-LOCAL]`**: Independent commands, builds, or scripts manually executed by the human developer on their host machine.
3. **`[REMOTE-CI]`**: Automated workflows executed on remote GitHub Actions runners triggered by git events.
4. **`[MANUAL-BROWSER]`**: Visual UI checks, interactive network inspection, or manual walkthrough in a local browser runtime.

---

## 2. Completed Milestone History

### Milestone 1A — Repository and Monorepo Foundation

- **Status**: `COMPLETED`
- **Scope**: Initialize repository structure, workspace orchestration, and runtime version pin.
- **Files / Packages**:
  - `package.json` (root pnpm workspace config, private: true)
  - `pnpm-workspace.yaml` (defining `apps/*` and `packages/*`)
  - `turbo.json` (Turborepo 2.11.10 pipeline orchestration)
  - `.nvmrc` (pinned to Node.js 26)
  - `.gitignore`, `.editorconfig`
- **Verification**: `[AGENT-LOCAL]`
  - Verified Node.js `v26.12.1` and pnpm `12.16.1`.
  - Workspace resolution confirmed across `apps` and `packages`.
- **Known Limitations**: Baseline repository scaffolding only; no applications, packages, or CI configured.
- **Commit Status**: Preserved in git repository state (developer-controlled commits).

---

### Milestone 1B — Shared TypeScript, ESLint, and Prettier Tooling

- **Status**: `COMPLETED`
- **Scope**: Establish strict monorepo-wide code quality, formatting, and compiler settings.
- **Files / Packages**:
  - `tsconfig.base.json` (TypeScript 6.0.3 base with `strict: true`, modern ES target, node module resolution)
  - `eslint.config.mjs` (flat ESLint 10.14.0 configuration with `@eslint/js`, `typescript-eslint`, React/Next rules)
  - `.prettierrc.json`, `.prettierignore` (consistent formatting across Markdown, JSON, TS, and CSS)
- **Verification**: `[AGENT-LOCAL]`
  - `pnpm run lint:root` passed with 0 errors.
  - `pnpm run format:check` validated all configuration files.
- **Known Limitations**: Tooling configured at repository root; per-application extension configs created during respective scaffolding milestones.
- **Commit Status**: Preserved in git repository state.

---

### Milestone 1C-A — Next.js Frontend Application Scaffold

- **Status**: `COMPLETED`
- **Scope**: Scaffold modern web application for future visual DAG workflow editor.
- **Files / Packages**:
  - `apps/web/package.json` (`@flowforge/web`, Next.js 16.4.5, React 19.3.1)
  - `apps/web/src/app/*` (App Router layout, placeholder landing page, global CSS)
  - `apps/web/tsconfig.json` (extends `tsconfig.base.json` with Next.js plugin)
  - `apps/web/eslint.config.mjs` (extends root ESLint rules with Next-specific configs)
- **Verification**: `[AGENT-LOCAL]`
  - `pnpm --filter @flowforge/web build` passed with standalone output.
  - `pnpm --filter @flowforge/web lint` passed with 0 warnings.
  - `pnpm --filter @flowforge/web typecheck` completed with zero TypeScript errors.
- **Known Limitations**: Static landing page placeholder only; React Flow visual canvas and execution controls deferred to Phase 4.
- **Commit Status**: Preserved in git repository state.

---

### Milestone 1C-B — NestJS API Application Scaffold

- **Status**: `COMPLETED`
- **Scope**: Scaffold backend HTTP API service and initial health probe endpoint.
- **Files / Packages**:
  - `apps/api/package.json` (`@flowforge/api`, NestJS 12.3.2, `@nestjs/common`, `@nestjs/core`, `@nestjs/platform-express`, `reflect-metadata`)
  - `apps/api/src/main.ts` (API entrypoint listening on port 4000, global `/api/v1` prefix)
  - `apps/api/src/app.module.ts` (root application module)
  - `apps/api/src/modules/health/*` (`HealthController`, `HealthService` returning system status)
  - `apps/api/tsconfig.json`, `apps/api/tsconfig.build.json`, `apps/api/nest-cli.json`
- **Verification**: `[AGENT-LOCAL]`
  - `pnpm --filter @flowforge/api build` passed via standard NestJS CLI compiler (@nestjs/cli).
  - `pnpm --filter @flowforge/api lint` passed with 0 errors.
  - `pnpm --filter @flowforge/api typecheck` passed cleanly.
- **Known Limitations**: Health check returns in-memory synthetic payload; PostgreSQL database connections and Redis queue connections not yet implemented.
- **Commit Status**: Changes staged in git index by developer.

---

### Milestone 1C-C — Standalone Background Worker Foundation

- **Status**: `COMPLETED`
- **Scope**: Scaffold independent Node.js background process isolated from API process.
- **Files / Packages**:
  - `apps/worker/package.json` (`@flowforge/worker`, standalone Node.js process)
  - `apps/worker/src/main.ts` (Process entrypoint logging startup diagnostic and exiting cleanly with code 0)
  - `apps/worker/tsconfig.json`, `apps/worker/tsconfig.build.json`
- **Verification**: `[AGENT-LOCAL]`
  - `pnpm --filter @flowforge/worker build` built Node.js execution target cleanly.
  - `pnpm --filter @flowforge/worker lint` passed with 0 errors.
  - `pnpm --filter @flowforge/worker typecheck` passed with 0 errors.
- **Known Limitations**: Worker executes a minimal scaffold diagnostic rather than an active queue consumer; BullMQ integration, job consumption, and signal-driven graceful shutdown deferred to Phase 3.
- **Commit Status**: Preserved in git repository state.

---

### Milestone 1D — Shared Contracts Package Boundaries

- **Status**: `COMPLETED`
- **Scope**: Establish `@flowforge/contracts` workspace package to eliminate direct coupling between API, worker, and web frontend.
- **Files / Packages**:
  - `packages/contracts/package.json` (`@flowforge/contracts`, pure ESM package with NodeNext module resolution and declaration maps)
  - `packages/contracts/src/health/*` (`HealthResponse`, `HealthStatus`, `ServiceHealth` type contracts)
  - `packages/contracts/src/index.ts` (clean public barrel exports)
  - `apps/api`, `apps/worker`, `apps/web` updated to reference `@flowforge/contracts: workspace:*`
- **Verification**: `[AGENT-LOCAL]`
  - `pnpm --filter @flowforge/contracts build` generated `.d.ts` and ESM dist outputs.
  - `apps/api` successfully imports and returns typed `HealthResponse` from `@flowforge/contracts`.
  - Turborepo task graph correctly enforced `^build` compilation order.
- **Known Limitations**: Contracts package currently defines only health contracts; workflow definitions, DAG schemas, and execution event contracts deferred to Phase 2.
- **Commit Status**: Preserved in git repository state.

---

### Milestone 1E-A — NestJS API Automated Testing Infrastructure

- **Status**: `COMPLETED`
- **Scope**: Establish automated integration and dependency injection testing for NestJS API.
- **Files / Packages**:
  - `apps/api/package.json` (integrated Vitest, Supertest, `@swc/core`)
  - `apps/api/vitest.config.ts` (SWC plugin via `unplugin-swc` enabling decorator metadata reflection in Vitest tests)
  - `apps/api/test/health.e2e-spec.ts` (Supertest end-to-end integration test against `/api/v1/health`)
  - `apps/api/test/dependency-injection.spec.ts` (NestJS DI container reflection test)
  - `pnpm-workspace.yaml` (approved `@swc/core` native package build in pnpm 12)
- **Verification**: `[AGENT-LOCAL]`
  - `pnpm --filter @flowforge/api test` executed 2 test files, 4 tests passed in ~3.5s.
- **Known Limitations**: Tests exercise in-memory modules; real database integration tests pending Phase 2.
- **Commit Status**: Preserved in git repository state.

---

### Milestone 1E-B1 — Standalone Worker Process Testing

- **Status**: `COMPLETED`
- **Scope**: Implement automated process lifecycle and signal handling tests for background worker.
- **Files / Packages**:
  - `apps/worker/vitest.config.ts` (Vitest test configuration)
  - `apps/worker/test/worker-process.spec.ts` (Spawns worker child process via `child_process.execFile`, verifies startup diagnostic message in stdout, and asserts clean exit code 0)
- **Verification**: `[AGENT-LOCAL]`
  - `pnpm --filter @flowforge/worker test` executed 1 test file, 1 test passed in ~780ms.
- **Known Limitations**: Verifies process execution and clean exit code 0 only; does not test BullMQ queue polling, distributed lock acquisition, or graceful signal handling.
- **Commit Status**: Preserved in git repository state.

---

### Milestone 1E-B2 — Shared Contracts Compile-Time Verification

- **Status**: `COMPLETED`
- **Scope**: Implement compile-time type verification for shared contract types.
- **Files / Packages**:
  - `packages/contracts/tsconfig.test.json` (test TypeScript configuration with `noEmit: true`)
  - `packages/contracts/test/health-response.type-test.ts` (validates type assignability and rejects invalid enum/structural shapes via `@ts-expect-error`)
  - `packages/contracts/package.json` (added `typecheck:test` and `test` scripts)
- **Verification**: `[AGENT-LOCAL]`
  - `pnpm --filter @flowforge/contracts test` (`pnpm run build && pnpm run typecheck:test`) succeeded with 0 errors.
- **Known Limitations**: Compile-time verification only; runtime payload validation (Zod schemas) deferred to Phase 2.
- **Commit Status**: Preserved in git repository state.

---

### Milestone 1E-C — Monorepo Testing Infrastructure Audit

- **Status**: `COMPLETED`
- **Scope**: Perform comprehensive repository-wide audit of all testing configurations, scripts, and Turborepo pipeline caching.
- **Files / Packages**:
  - Monorepo root `package.json`, `turbo.json`, package vitest configs
  - `packages/contracts/tsconfig.test.json` (Prettier whitespace normalized)
- **Verification**: `[AGENT-LOCAL]`
  - Executed full test pipeline across 4 workspace packages:
    - `pnpm run lint:root` -> passed
    - `pnpm run lint` -> 4 successful tasks
    - `pnpm run typecheck` -> 5 successful tasks
    - `pnpm run build` -> 5 successful tasks
    - `pnpm run test` -> 4 successful tasks (API: 4 tests passed, Worker: 1 test passed, Contracts: typecheck passed)
- **Known Limitations**: Verification completed in local environment; remote CI execution pending repository push to GitHub.
- **Commit Status**: Preserved in git repository state.

---

### Milestone 1F-A — Product Requirements & System Architecture Documentation

- **Status**: `COMPLETED`
- **Scope**: Author comprehensive product requirements and architectural blueprints.
- **Files / Packages**:
  - `PRD.md` (Product vision, user personas, MVP scope, flagship PR review workflow, functional/non-functional requirements)
  - `ARCHITECTURE.md` (System topology, execution state machine, transactional outbox pattern, failure domains)
  - `README.md` (updated with documentation navigation links)
- **Verification**: `[AGENT-LOCAL]`
  - Verified Markdown links across all documents.
  - Formatted with Prettier (`pnpm run format:check`).
  - Ran monorepo lint and typecheck regression checks with zero errors.
- **Known Limitations**: Documentation represents architectural blueprint; application feature implementation remains for subsequent phases.
- **Commit Status**: Preserved in git repository state.

---

### Milestone 1F-B1 — Technical Decision Register & Architecture Decision Records

- **Status**: `COMPLETED`
- **Scope**: Author centralized technical decision register and 4 foundational Architecture Decision Records (ADRs).
- **Files / Packages**:
  - `TECHNICAL_DECISIONS.md` (Centralized decision register with 16 tracked technology and architectural decisions)
  - `docs/adr/0001-monorepo-and-application-boundaries.md` (ADR-0001: Monorepo boundaries)
  - `docs/adr/0002-asynchronous-api-worker-separation.md` (ADR-0002: Async API/worker separation)
  - `docs/adr/0003-dag-workflows-and-immutable-versions.md` (ADR-0003: Immutable DAG workflows)
  - `docs/adr/0004-at-least-once-processing-and-reliability.md` (ADR-0004: At-least-once processing & reliability)
  - `PRD.md`, `ARCHITECTURE.md` (refined for transactional outbox vs Redis Pub/Sub, conditional DAG execution, candidate infra versions, workflow reproducibility boundaries)
  - `README.md` (updated to index decision register and ADRs)
- **Verification**: `[AGENT-LOCAL]`
  - Verified internal Markdown links and ADR references.
  - Prettier formatting validated.
  - Full regression checks passed (`lint:root`, `lint`, `typecheck`, `build`, `test`).
- **Known Limitations**: Documents record architectural decisions as `ACCEPTED`; implementation of persistence, queues, and workflows remains pending.
- **Commit Status**: Preserved in git repository state.

---

---

### Milestone 1F-B2 & 1F-B2-FIX — Development Plan, Engineering Progress Log, Changelog, and Accuracy Remediation

- **Status**: `COMPLETED`
- **Scope**: Author comprehensive implementation plan, evidence-based development log, repository changelog, governance index, and execute Milestone 1F-B2-FIX documentation accuracy corrections.
- **Accuracy Corrections**:
  - Corrected tooling versions to match actual manifests: TypeScript 6.0.3, ESLint 10.14.0, Next.js 16.4.5, React 19.3.1, NestJS 12.3.2, Vitest 5.1.0.
  - Clarified NestJS build compiler as `@nestjs/cli` (`tsc`) while identifying SWC (`unplugin-swc`) strictly as the Vitest test transformer for decorator metadata reflection.
  - Corrected background worker description: documented actual behavior as a standalone diagnostic entrypoint exiting cleanly with code 0; removed premature graceful-shutdown and heartbeat claims (deferred to Phase 3 BullMQ milestone).
  - Corrected contracts package description: confirmed pure ESM package (`NodeNext`) with generated TypeScript declaration files; removed inaccurate dual ESM/CJS claims.
- **Files Created / Modified**:
  - `DEVELOPMENT_PLAN.md` (Created: Roadmap, Phase 1-4 breakdown, acceptance criteria, critical path, risks)
  - `DEVELOPMENT_LOG.md` (Created / Corrected: Verification evidence hierarchy, historical milestone log, progress template)
  - `CHANGELOG.md` (Created / Corrected: Keep a Changelog format tracking unreleased foundation additions, changes, and fixes)
  - `README.md` (Modified: Linked new governance and planning documents)
- **Verification**: `[AGENT-LOCAL]`
  - Markdown link resolution: 100% of relative links verified on disk with zero errors.
  - Prettier formatting: `pnpm exec prettier --write` executed; `pnpm run format:check` confirmed 100% compliance.
  - Git whitespace diff: `git diff --check` exited with code 0 (no whitespace errors).
  - Monorepo regression suite:
    - `pnpm run lint:root` -> passed with exit code 0
    - `pnpm run lint` -> 4 successful tasks (exit code 0)
    - `pnpm run typecheck` -> 5 successful tasks (exit code 0)
    - `pnpm run build` -> 4 successful tasks (exit code 0)
    - `pnpm run test` -> 4 successful tasks (exit code 0; 4 API tests, 1 worker test, contracts type tests)
- **Known Limitations**: Verified locally in agent environment; remote CI pipeline configuration pending Milestone 1G.
- **Commit Status**: Preserved in working tree (developer-controlled commits).

---

### Milestone 1G — GitHub Actions Continuous Integration Foundation

- **Status**: `COMPLETED`
- **Scope**: Author `.github/workflows/ci.yml` defining deterministic automated quality and test pipeline on `ubuntu-latest` with Node.js 26 and pnpm 12.
- **Workflow Architecture**:
  - Triggers: `push` (to `main`), `pull_request` (targeting `main`), and manual `workflow_dispatch`.
  - Permissions: Strict least-privilege `contents: read` (no write permissions, zero secrets).
  - Actions: `actions/checkout@v7` (with `persist-credentials: false`), `pnpm/action-setup@v6` (version from `package.json`), `actions/setup-node@v7` (pinned via `.nvmrc` Node 26 with `cache: 'pnpm'`).
  - Single Job: `quality-and-tests` on `ubuntu-latest` with `timeout-minutes: 20`.
- **Verification**: `[AGENT-LOCAL]` / `[REMOTE-CI]`
  - Local verification executed all 10 pipeline steps cleanly.
  - Remote CI executed on GitHub Actions upon push and passed.
- **Commit Status**: Committed in `ab5ca64` and pushed to GitHub.

---

### Milestone 1H — Final Phase 1 Verification and Developer-Controlled Commit

- **Status**: `COMPLETED`
- **Scope**: Final read-only engineering foundation audit, formatting normalization, developer-controlled staging, commit creation, and push.
- **Commit Details**: Commit `ab5ca64 feat: complete phase 1 engineering foundation` on branch `main`.

---

## 3. Implementation history

### Milestone 2A-A — Basic Workflow Graph Contracts and Zod Runtime Schemas

- **Status**: `COMPLETED`
- **Scope**: Extend `@flowforge/contracts` with framework-independent Zod 4 runtime schemas and inferred TypeScript types for basic workflow graphs.
- **Dependencies Added**:
  - `zod@4.6.7` (production dependency in `@flowforge/contracts`)
  - `vitest@5.1.0` (development dependency in `@flowforge/contracts`)
- **Deliverables**:
  - `WorkflowNodeTypeSchema` & `WorkflowNodeType`: Enum of 7 approved V1 node kinds (`INPUT`, `TRANSFORM`, `CONDITION`, `LLM`, `MCP_TOOL`, `APPROVAL`, `OUTPUT`).
  - `WorkflowIdentifierSchema` & `WorkflowIdentifier`: Strict 1–128 character identifier validating non-empty, non-whitespace strings while strictly preserving identity without silent trimming or mutation.
  - `WorkflowNodeSchema` & `WorkflowNode`: Validates `id`, `type`, `position` (finite `x`, `y` numbers), and `config` (`z.record(z.string(), z.json())`) with `.strict()`.
  - `WorkflowEdgeSchema` & `WorkflowEdge`: Validates `id`, `source`, `target` with `.strict()`.
  - `WorkflowGraphSchema` & `WorkflowGraph`: Validates `{ nodes, edges }` with `.strict()`, supporting empty graphs as draft canvases.
  - Public exports in `@flowforge/contracts/src/index.ts`.
- **Architectural Boundary**: Enforces strict structural schema validation only. Cycle detection, duplicate ID checking, reachability, and publishability are decoupled and deferred to Phase 2 graph core.
- **Verification**: `[AGENT-LOCAL]`
  - 29 Vitest runtime schema tests passed (positive parsing, data preservation, negative rejections, structural vs. semantic boundaries).
  - Existing compile-time type tests (`health-response.type-test.ts`) verified via `tsc --noEmit -p tsconfig.test.json`.
  - Clean-build verified: deleting `packages/contracts/dist` and executing `pnpm test` successfully rebuilds ESM declarations and passes all tests.
  - Negative test mutation verified: intentional test failure logged visible diff with nonzero exit code.
  - Monorepo regression passed cleanly across API, worker, web, and root.
- **Commit Status**: Preserved in working tree (developer-controlled commits).

### Milestone 2A-B1a — INPUT Node Configuration Schema and Validation Tests

- **Status**: `COMPLETED`
- **Scope**: Implement standalone, strict Zod runtime configuration schema and inferred TypeScript types for the `INPUT` workflow node in `@flowforge/contracts`.
- **Files Created**:
  - `packages/contracts/src/workflow/node-configs/input-config.ts`
  - `packages/contracts/test/input-config.spec.ts`
- **Files Modified**:
  - `packages/contracts/src/index.ts` (public barrel exports)
- **Deliverables**:
  - `InputFieldTypeSchema` & `InputFieldType`: Enum of 4 approved V1 field types (`string`, `number`, `boolean`, `json`).
  - `InputFieldDefinitionSchema` & `InputFieldDefinition`: Strict definition requiring `name` (`WorkflowIdentifierSchema`), `type` (`InputFieldTypeSchema`), `required` (`boolean`), optional `description` (max 500 chars), and optional `defaultValue` (`z.json()`).
  - Strict Default-Value Type Compatibility: Custom `.superRefine` validating that if `defaultValue` is present, it matches the declared field type (e.g., string for `string`, finite number for `number`, boolean for `boolean`, valid JSON for `json`), rejecting non-finite numbers (`NaN`, `Infinity`), non-JSON values, and explicit `undefined`.
  - `InputNodeConfigSchema` & `InputNodeConfig`: Strict object requiring `fields` array (0 to 50 items), with `.superRefine` enforcing exact unique field names without silent mutation or normalization. Zero-field configurations (`fields: []`) are supported for parameterless triggers.
  - Draft Compatibility: Preserved structural `WorkflowNodeSchema` allowing empty `{ config: {} }` during canvas drafting, while `InputNodeConfigSchema` strictly validates typed input configurations.
- **Verification**: `[AGENT-LOCAL]`
  - 29 Vitest runtime tests in `test/input-config.spec.ts` passing (8 positive, 16 negative, 4 boundary/draft compatibility, and compile-time type inference checks).
  - 29 existing Vitest tests in `test/workflow-schema.spec.ts` continue passing without modification (58 total tests in contracts).
  - TypeScript test typecheck (`typecheck:test`) and build clean.
  - Full monorepo verification: `format:check`, `lint:root`, `lint`, `typecheck`, `build`, and `test` (63 total tests across api, worker, and contracts) all passing with exit code 0.
- **Commit Status**: Preserved in working tree (developer-controlled commits).

### Milestone 2A-B1b — Value Bindings and OUTPUT Node Configuration

- **Status**: `COMPLETED`
- **Scope**: Extend `@flowforge/contracts` with reusable, explicit value binding schemas (`LiteralBindingSchema`, `InputValueReferenceSchema`, `NodeOutputValueReferenceSchema`, `ValueReferenceSchema`, `ReferenceBindingSchema`, `ValueBindingSchema`) and the strict `OutputNodeConfigSchema`.
- **Files Created**:
  - `packages/contracts/src/workflow/primitives/value-binding.ts`
  - `packages/contracts/src/workflow/node-configs/output-config.ts`
  - `packages/contracts/test/value-binding.spec.ts`
  - `packages/contracts/test/output-config.spec.ts`
- **Files Modified**:
  - `packages/contracts/src/index.ts` (public exports)
  - `README.md`
  - `DEVELOPMENT_PLAN.md`
  - `CHANGELOG.md`
- **Deliverables**:
  - `PropertyPathSegmentSchema`: Bounded string (1–128 chars) validating path segments while preserving exact text, dots, spaces, and punctuation.
  - `LiteralBindingSchema` & `LiteralBinding`: Strictly validates JSON values, rejecting undefined, functions, symbols, BigInt, and extra keys. Preserves literal string templates (e.g. `"{{input.value}}"`) without automatic interpolation.
  - `InputValueReferenceSchema` & `InputValueReference`: Explicit reference with `source: 'input'`, `field: WorkflowIdentifier`, and bounded `path: string[]` (max 16 segments). Empty array targets whole input field.
  - `NodeOutputValueReferenceSchema` & `NodeOutputValueReference`: Explicit reference with `source: 'node_output'`, `nodeId: WorkflowIdentifier`, and bounded `path: string[]` (max 16 segments). Avoids ambiguous dotted notation; node IDs containing dots remain intact without string splitting.
  - `ValueBindingSchema` & `ValueBinding`: Discriminated union on `type` (`'literal' | 'reference'`) with strict compile-time discriminator narrowing.
  - `OutputNodeConfigSchema` & `OutputNodeConfig`: Strict object requiring `payloadMapping: Record<WorkflowIdentifier, ValueBinding>` (1 to 50 fields). Terminal behavior decoupled from schema (enforced by graph topology).
  - Draft Compatibility: Preserved structural `WorkflowNodeSchema` allowing empty `{ config: {} }` during canvas drafting, while `OutputNodeConfigSchema` strictly validates typed output configurations.
- **Verification**: `[AGENT-LOCAL]`
  - 31 Vitest runtime tests in `test/value-binding.spec.ts` passing (positive literal/reference parsing, data preservation, negative rejections, compile-time narrowing).
  - 18 Vitest runtime tests in `test/output-config.spec.ts` passing (literal/reference/mixed mappings, key preservation, size limits, negative structural failures, boundary draft compatibility).
  - 58 existing Vitest tests (`test/workflow-schema.spec.ts` and `test/input-config.spec.ts`) continue passing without modification (107 total tests in contracts).
  - Clean-build verified: deleting `packages/contracts/dist` and executing `pnpm test` successfully rebuilds ESM declarations and passes all 107 tests.
  - Full monorepo verification: `format:check`, `lint:root`, `lint`, `typecheck`, `turbo run build --force`, and `turbo run test --force` (112 total tests across api, worker, and contracts) all passing with exit code 0.
- **Commit Status**: Preserved in working tree (developer-controlled commits).

### Milestone 2A-B1c — Declarative TRANSFORM Node Configuration Schemas

- **Status**: `COMPLETED`
- **Scope**: Extend `@flowforge/contracts` with standalone, strict declarative transformation schemas supporting 4 approved V1 operations (`json_pick`, `json_set`, `template_string`, `math_op`) via Zod discriminated unions.
- **Files Created**:
  - `packages/contracts/src/workflow/node-configs/transform-config.ts`
  - `packages/contracts/test/transform-config.spec.ts`
- **Files Modified**:
  - `packages/contracts/src/index.ts` (public exports)
  - `README.md`
  - `DEVELOPMENT_PLAN.md`
  - `CHANGELOG.md`
- **Deliverables**:
  - `JsonPickTransformRuleSchema` & `JsonPickTransformRule`: Extracts data from `ValueReference` into `targetKey`, with optional JSON `fallbackValue` (strictly rejecting explicit `undefined`).
  - `JsonSetTransformRuleSchema` & `JsonSetTransformRule`: Assigns explicit `ValueBinding` to `targetKey` without mutation of upstream data.
  - `TemplateTextSegmentSchema`, `TemplateReferenceSegmentSchema`, `TemplateSegmentSchema`: Declarative template segment building blocks (1 to 100 segments, max 5000 chars total static text) avoiding ambiguous dotted string splitting.
  - `TemplateStringTransformRuleSchema` & `TemplateStringTransformRule`: Ordered concatenation of text and reference segments with exact authored whitespace/casing preservation.
  - `MathOperatorSchema`, `MathOpTransformRuleSchema` & `MathOpTransformRule`: Bounded binary arithmetic (`add`, `subtract`, `multiply`, `divide`) enforcing finite numbers on literal operands and rejecting division by zero at configuration validation time.
  - `TransformRuleSchema`: Discriminated union on `operation` enabling precise compile-time TypeScript narrowing.
  - `TransformNodeConfigSchema` & `TransformNodeConfig`: Strict object requiring 1 to 50 transform rules with `.superRefine` enforcing unique `targetKey` names across rules (`rules[index].targetKey`).
  - Draft Compatibility: Preserved structural `WorkflowNodeSchema` allowing empty `{ config: {} }` during canvas drafting, while `TransformNodeConfigSchema` strictly validates typed transform configurations.
- **Verification**: `[AGENT-LOCAL]`
  - 43 Vitest runtime tests in `test/transform-config.spec.ts` passing (positive operation parsing, data preservation, negative rejections, compile-time narrowing, boundary draft compatibility).
  - 107 existing Vitest tests (`test/workflow-schema.spec.ts`, `test/input-config.spec.ts`, `test/value-binding.spec.ts`, `test/output-config.spec.ts`) continue passing without modification (150 total tests in contracts).
  - Clean-build verified: deleting `packages/contracts/dist` and executing `pnpm test` successfully rebuilds ESM declarations and passes all 150 tests.
  - Full monorepo verification: `format:check`, `lint:root`, `lint`, `typecheck`, `turbo run build --force`, and `turbo run test --force` (155 total tests across api, worker, and contracts) all passing with exit code 0.
- **Commit Status**: Preserved in working tree (developer-controlled commits).

---

### Milestone 2A-B2a — CONDITION Configuration and Explicit Branch Metadata

- **Date**: 2026-11-04
- **Status**: `COMPLETED`
- **Scope**: Extend `@flowforge/contracts` with standalone, strict configuration schemas for the `CONDITION` node and explicit branch routing metadata on `WorkflowEdgeSchema`.
- **Files Created**:
  - `packages/contracts/src/workflow/node-configs/condition-config.ts`
  - `packages/contracts/test/condition-config.spec.ts`
  - `packages/contracts/test/condition-edge.spec.ts`
- **Files Modified**:
  - `packages/contracts/src/workflow/workflow-edge.ts` (added `ConditionOutcomeSchema`, `conditionOutcome?: ConditionOutcomeSchema`, `.superRefine` rejecting explicit `undefined`)
  - `packages/contracts/src/index.ts` (public exports)
  - `README.md`
  - `DEVELOPMENT_PLAN.md`
  - `CHANGELOG.md`
- **Deliverables**:
  - `BinaryConditionOperatorSchema` & `BinaryConditionOperator`: 8 approved binary comparison operators (`equals`, `not_equals`, `greater_than`, `less_than`, `greater_than_or_equal`, `less_than_or_equal`, `contains`, `not_contains`).
  - `BinaryConditionConfigSchema` & `BinaryConditionConfig`: Binary predicate requiring both `left` and `right` operands as `ValueBindingSchema`.
  - `UnaryConditionOperatorSchema` & `UnaryConditionOperator`: 4 approved unary comparison operators (`is_empty`, `is_not_empty`, `is_null`, `is_not_null`).
  - `UnaryConditionConfigSchema` & `UnaryConditionConfig`: Unary predicate requiring `left` as `ValueBindingSchema` and strictly forbidding `right` via `.strict()`.
  - `ConditionNodeConfigSchema` & `ConditionNodeConfig`: Discriminated union of binary and unary configurations enabling exact compile-time TypeScript narrowing.
  - `ConditionOutcomeSchema` & `ConditionOutcome`: Explicit domain enum (`'TRUE' | 'FALSE'`).
  - `WorkflowEdgeSchema` Extension: Added optional `conditionOutcome?: ConditionOutcomeSchema` with `.superRefine` rejecting explicit `undefined`, strictly separating edge routing targets from condition node configuration.
  - Schema Boundaries & Draft Compatibility: `WorkflowNodeSchema` permits draft CONDITION nodes with `{ config: {} }`, while `ConditionNodeConfigSchema` enforces complete predicate definitions. Edge counts and dangling reference validations are decoupled and reserved for graph analysis algorithms.
- **Verification**: `[AGENT-LOCAL]`
  - 31 Vitest runtime tests in `test/condition-config.spec.ts` passing (positive operator tests, literal preservation, negative rejections, compile-time narrowing, boundary draft compatibility).
  - 14 Vitest runtime tests in `test/condition-edge.spec.ts` passing (standard edges, TRUE/FALSE edges, explicit undefined rejections, boundary graph integration).
  - 150 existing Vitest tests continue passing without modification (195 total tests in contracts).
  - Clean-build verified: deleting `packages/contracts/dist` and executing `pnpm test` successfully rebuilds ESM declarations and passes all 195 tests.
  - Full monorepo verification: `format:check`, `lint:root`, `lint`, `typecheck`, `turbo run build --force`, and `turbo run test --force` (200 total tests across api, worker, and contracts) all passing with exit code 0.
- **Commit Status**: Preserved in working tree (developer-controlled commits).

---

### Milestone 2A-B2b — LLM Node Configuration Schema and Validation Tests

- **Date**: 2026-11-04
- **Status**: `COMPLETED`
- **Scope**: Extend `@flowforge/contracts` with standalone, strict configuration schemas for the `LLM` workflow node, string-only prompt literal binding, prompt discriminated union, and optional generation parameters.
- **Files Created**:
  - `packages/contracts/src/workflow/node-configs/llm-config.ts`
  - `packages/contracts/test/llm-config.spec.ts`
- **Files Modified**:
  - `packages/contracts/src/index.ts` (public exports)
  - `README.md`
  - `DEVELOPMENT_PLAN.md`
  - `CHANGELOG.md`
- **Deliverables**:
  - `LlmPromptLiteralBindingSchema` & `LlmPromptLiteralBinding`: Requires string-only prompt literal (`type: 'literal'`, `value: string`, 1–10,000 characters, non-whitespace-only) strictly rejecting non-string JSON values, numbers, and nulls.
  - `LlmPromptBindingSchema` & `LlmPromptBinding`: Discriminated union of `LlmPromptLiteralBindingSchema` and existing `ReferenceBindingSchema`, enabling compile-time TypeScript narrowing.
  - `LlmResponseFormatSchema` & `LlmResponseFormat`: Approved V1 response format modes (`'text' | 'json'`).
  - `LlmNodeConfigSchema` & `LlmNodeConfig`: Strict object schema requiring provider (1–50 chars, reject whitespace-only), model (1–100 chars, reject whitespace-only, preserves punctuation), and prompt binding.
  - Optional Generation Parameters: `systemInstruction` (1–5,000 chars, reject whitespace-only), `temperature` (bounded finite number 0–2), `maxTokens` (integer 1–16,384), and `responseFormat`.
  - Strict Security & Serialization Boundaries: Rejects unknown properties (e.g. `apiKey`, `clientSecret`, `baseUrl`) and explicitly present `undefined` optional fields via `.superRefine`. Zero embedded credentials, zero hardcoded vendor enums, and zero assumptions about vendor APIs.
  - Draft Compatibility: Preserved structural `WorkflowNodeSchema` allowing `{ config: {} }` during canvas drafting, while `LlmNodeConfigSchema` strictly validates declared configurations for execution readiness.
- **Verification**: `[AGENT-LOCAL]`
  - 50 Vitest runtime tests in `test/llm-config.spec.ts` passing (positive configurations, multiline prompt preservation, punctuation retention, negative rejections, credential rejections, boundary draft compatibility, and compile-time narrowing).
  - 195 existing Vitest tests continue passing without modification (245 total tests in contracts).
  - Clean-build verified: deleting `packages/contracts/dist` and executing `pnpm test` successfully rebuilds ESM declarations and passes all 245 tests.
  - Full monorepo verification: `format:check`, `lint:root`, `lint`, `typecheck`, `turbo run build --force`, and `turbo run test --force` (250 total tests across api, worker, and contracts) all passing with exit code 0.
- **Commit Status**: Preserved in working tree (developer-controlled commits).

---

### Milestone 2A-B2c — MCP_TOOL Node Configuration Schema and Validation Tests

- **Date**: 2026-11-04
- **Status**: `COMPLETED`
- **Scope**: Extend `@flowforge/contracts` with standalone, strict configuration schemas for the `MCP_TOOL` workflow node, tool argument mappings, and execution timeout parameters.
- **Files Created**:
  - `packages/contracts/src/workflow/node-configs/mcp-tool-config.ts`
  - `packages/contracts/test/mcp-tool-config.spec.ts`
- **Files Modified**:
  - `packages/contracts/src/index.ts` (public exports)
  - `README.md`
  - `DEVELOPMENT_PLAN.md`
  - `CHANGELOG.md`
- **Deliverables**:
  - `McpToolNameSchema` & `McpToolName`: Validates external tool names (1–128 chars, non-whitespace-only) allowing standard tool punctuation (`_`, `-`, `/`, `.`, `@`).
  - `McpToolArgumentNameSchema` & `McpToolArgumentName`: Validates external tool parameter names (1–128 chars, non-whitespace-only) allowing dots, hyphens, and spaces to match external JSON Schema property conventions.
  - `McpToolNodeConfigSchema` & `McpToolNodeConfig`: Strict object schema requiring `integrationRef` (opaque workspace-scoped reference under `WorkflowIdentifierSchema`, 1–128 chars) and `toolName`. Supports optional `arguments` mapping (`Record<string, ValueBinding>`, max 50 entries) and optional `timeoutMs` (integer milliseconds, bounded 500–300,000 ms).
  - Strict Security & Authorization Boundaries: Rejects unknown properties (e.g. `apiKey`, `serverUrl`, `baseUrl`, `transport`, `command`, `env`), self-authorization bypass fields (`safeToRun`, `bypassApproval`), and explicitly present `undefined` optional fields via `.superRefine`. Zero embedded credentials, zero dynamic code/shell execution, and zero filesystem or network calls.
  - Draft Compatibility: Preserved structural `WorkflowNodeSchema` allowing `{ config: {} }` during canvas drafting, while `McpToolNodeConfigSchema` strictly validates declared configurations for execution readiness.
- **Verification**: `[AGENT-LOCAL]`
  - 51 Vitest runtime tests in `test/mcp-tool-config.spec.ts` passing (positive configurations, argument mappings, boundary timeouts, negative rejections, credential rejections, self-authorization rejections, draft compatibility, and compile-time narrowing).
  - 245 existing Vitest tests continue passing without modification (296 total tests in contracts).
  - Clean-build verified: deleting `packages/contracts/dist` and executing `pnpm test` successfully rebuilds ESM declarations and passes all 296 tests.
  - Full monorepo verification: `format:check`, `lint:root`, `lint`, `typecheck`, `turbo run build --force`, and `turbo run test --force` (301 total tests across api, worker, and contracts) all passing with exit code 0.
- **Commit Status**: Preserved in working tree (developer-controlled commits).

---

### Milestone 2A-B2d — Human APPROVAL Node Configuration Schema and Validation Tests

- **Date**: 2026-11-04
- **Status**: `COMPLETED`
- **Scope**: Extend `@flowforge/contracts` with standalone, strict configuration schemas for the human `APPROVAL` workflow node, approver role policy, and timeout handling parameters.
- **Files Created**:
  - `packages/contracts/src/workflow/node-configs/approval-config.ts`
  - `packages/contracts/test/approval-config.spec.ts`
- **Files Modified**:
  - `packages/contracts/src/index.ts` (public exports)
  - `README.md`
  - `DEVELOPMENT_PLAN.md`
  - `CHANGELOG.md`
- **Deliverables**:
  - `ApproverRoleSchema` & `ApproverRole`: 3 approved workspace membership roles (`OWNER`, `ADMIN`, `MEMBER`) as configuration identifiers.
  - `ApprovalPolicySchema` & `ApprovalPolicy`: Requires `roles: ApproverRole[]` (1–3 unique roles), rejecting duplicate roles via `.superRefine` reporting errors at `policy.roles[index]` while preserving authored order.
  - `ApprovalTimeoutActionSchema` & `ApprovalTimeoutAction`: Explicit timeout expiration actions (`'REJECT' | 'EXPIRE'`), strictly forbidding automatic approval.
  - `ApprovalNodeConfigSchema` & `ApprovalNodeConfig`: Strict object schema requiring `title` (1–120 characters, non-whitespace-only), `policy`, `timeoutMinutes` (integer 1–10,080 / 7 days), and `timeoutAction`, with optional `description` (up to 1,000 characters).
  - Strict Security Boundaries & Serialization: Rejects unknown properties, self-authorization bypass fields (`autoApprove`, `bypassApproval`, etc.), runtime decision state (`status`, `decision`, `approverUserId`), and explicitly present `undefined` optional fields via `.superRefine`.
  - Draft Compatibility: Preserved structural `WorkflowNodeSchema` allowing `{ config: {} }` during canvas drafting, while `ApprovalNodeConfigSchema` strictly validates complete declarations for publish/execution readiness.
- **Verification**: `[AGENT-LOCAL]`
  - 45 Vitest runtime tests in `test/approval-config.spec.ts` passing (positive configurations, role combinations, timeout boundaries, negative rejections, bypass rejections, draft compatibility, and compile-time narrowing).
  - 296 existing Vitest tests continue passing without modification (341 total tests in contracts).
  - Clean-build verified: deleting `packages/contracts/dist` and executing `pnpm test` successfully rebuilds ESM declarations and passes all 341 tests.
  - Full monorepo verification: `format:check`, `lint:root`, `lint`, `typecheck`, `turbo run build --force`, and `turbo run test --force` (346 total tests across api, worker, and contracts) all passing with exit code 0.
- **Commit Status**: Preserved in working tree (developer-controlled commits).

### Milestone 2A-B3a — Typed Workflow Node Composition and Discriminated Union

- **Date**: 2026-11-09
- **Status**: `COMPLETED`
- **Scope**: Extend `@flowforge/contracts` with a strictly validated Zod 4 discriminated union on property `type` (`ConfiguredWorkflowNodeSchema`, `ConfiguredWorkflowNode`) uniting all seven fully configured workflow node variants (`INPUT`, `TRANSFORM`, `CONDITION`, `LLM`, `MCP_TOOL`, `APPROVAL`, `OUTPUT`).
- **Files Created**:
  - `packages/contracts/src/workflow/configured-node.ts`
  - `packages/contracts/test/configured-node.spec.ts`
- **Files Modified**:
  - `packages/contracts/src/workflow/node-configs/input-config.ts` (narrow fix: explicit `undefined` check for `description` in `InputFieldDefinitionSchema` to maintain cross-contract JSON serializability invariant)
  - `packages/contracts/test/input-config.spec.ts` (regression test for `description: undefined`)
  - `packages/contracts/src/index.ts` (public exports)
  - `README.md`
  - `DEVELOPMENT_PLAN.md`
  - `DEVELOPMENT_LOG.md`
  - `CHANGELOG.md`
- **Deliverables**:
  - `ConfiguredWorkflowNodeSchema` & `ConfiguredWorkflowNode`: Zod 4 discriminated union on property `type` covering all seven approved V1 node variants (`ConfiguredInputNodeSchema`, `ConfiguredTransformNodeSchema`, `ConfiguredConditionNodeSchema`, `ConfiguredLlmNodeSchema`, `ConfiguredMcpToolNodeSchema`, `ConfiguredApprovalNodeSchema`, `ConfiguredOutputNodeSchema`).
  - Strict Object Validation & Structural Reuse: Reuses `WorkflowNodeSchema.shape.id` (`WorkflowIdentifierSchema`) and `WorkflowNodeSchema.shape.position` (`WorkflowNodePositionSchema`), enforcing `.strict()` on all variants to forbid unexpected top-level or config properties.
  - No AGENT or Fallback Types: Contains exactly 7 approved variants; no `AGENT` variant or catch-all fallback schema exists.
  - Cross-Contract Serializability & Narrow Fix: Discovered and corrected a cross-contract serializability inconsistency in `InputFieldDefinitionSchema` where `description: undefined` was accepted by `input-config.ts` but failed `WorkflowNodeSchema`'s `z.json()` validation. Added explicit `undefined` rejection to `InputFieldDefinitionSchema.superRefine`, aligning it with all other schemas and ensuring every configured node passes `WorkflowNodeSchema`.
  - Draft Compatibility Preservation: Generic `WorkflowNodeSchema` and `WorkflowGraphSchema` remain completely intact, continuing to accept incomplete draft nodes (`{ config: {} }`), while `ConfiguredWorkflowNodeSchema` strictly enforces complete type-specific configurations.
  - Non-Publication Boundary: Single-node configuration schema strictly decouples from graph topology, cycle detection, reachability, branch completeness, runtime credential authorization, or provider connectivity (deferred to Milestone 2B).
- **Verification**: `[AGENT-LOCAL]`
  - 43 Vitest runtime tests in `test/configured-node.spec.ts` passing (positive validation across all 7 node variants, schema variant selection, coordinate preservation, generic `WorkflowNodeSchema` compliance, JSON round-trip serialization, negative rejections, type-config mismatch rejections, unexpected property rejections, explicit `undefined` serializability rejections, draft compatibility, and compile-time TypeScript narrowing).
  - 1 regression test added in `test/input-config.spec.ts` passing (30 total tests in input-config).
  - 385 total Vitest tests in `@flowforge/contracts` across 11 test files passing.
  - Clean-build verified: deleting `packages/contracts/dist` and executing `pnpm test` successfully rebuilds ESM declarations and passes all 385 tests.
  - Full monorepo verification: `format:check`, `lint:root`, `lint`, `typecheck`, `turbo run build --force`, and `turbo run test --force` (390 total tests across api, worker, and contracts) all passing with exit code 0.
- **Commit Status**: Preserved in working tree (developer-controlled commits).

---

### Milestone 2A-B3b — Workflow-Level Node Configuration Validation and Diagnostics

- **Date**: 2026-11-09
- **Status**: `COMPLETED`
- **Scope**: Extend `@flowforge/contracts` with standalone and workflow-level node configuration validation functions (`validateNodeConfig`, `validateWorkflowNodeConfigs`, `formatValidationPath`) returning sanitized, structured, editor-ready diagnostics without short-circuiting.
- **Files Created**:
  - `packages/contracts/src/workflow/workflow-config-validation.ts`
  - `packages/contracts/test/workflow-config-validation.spec.ts`
- **Files Modified**:
  - `packages/contracts/src/index.ts` (public exports)
  - `README.md`
  - `DEVELOPMENT_PLAN.md`
  - `DEVELOPMENT_LOG.md`
  - `CHANGELOG.md`
- **Deliverables**:
  - `validateNodeConfig(type: WorkflowNodeType, config: unknown)`: Validates a single node's configuration object against the schema corresponding to its type. Exhaustive dispatch table via `Record<WorkflowNodeType, z.ZodTypeAny>` ensuring compile-time completeness. Pure, deterministic, and non-throwing.
  - `validateWorkflowNodeConfigs(graph: WorkflowGraph)`: Aggregates configuration issues across all nodes in a structurally valid draft graph without short-circuiting on the first error. Preserves exact node index, ID, and type.
  - `formatValidationPath(path)`: Formats structured path segments into human-readable dot and quoted bracket notation (`nodes[3].config.prompt`, `nodes[0].config.payloadMapping["result.summary"]`).
  - Diagnostic & Result Types: `NodeConfigValidationIssue`, `WorkflowNodeConfigValidationIssue`, `NodeConfigValidationResult`, `WorkflowNodeConfigValidationResult` with TypeScript discriminated union narrowing on `success`.
  - Non-Leaking Diagnostics: Issues contain only sanitized string/number paths, messages, codes, and displayPaths; raw configuration objects, user prompt text, secrets, and stack traces are excluded.
  - Draft Preservation: `WorkflowGraphSchema` and `WorkflowNodeSchema` continue to accept `{ config: {} }` for canvas drafts, while `validateWorkflowNodeConfigs` exposes structured validation diagnostics.
  - Non-Publication Boundary: Does not evaluate DAG cycles, reachability, branch completeness, or live integrations (deferred to Milestone 2B and Phase 3).
- **Verification**: `[AGENT-LOCAL]`
  - 47 Vitest runtime tests in `test/workflow-config-validation.spec.ts` passing (positive validation for all 7 node kinds, 7-node complete graph, empty graph, unresolvable upstream references, purity/determinism, non-mutation, negative rejections, multi-node error aggregation, multi-error intra-node retention, exact node index/ID/type preservation, nested numeric indices, punctuation in keys, raw value omission, JSON serializability, draft structural preservation, boundary decoupling, and compile-time narrowing).
  - 432 total Vitest tests in `@flowforge/contracts` across 12 test files passing.
  - Clean-build verified: deleting `packages/contracts/dist` and executing `pnpm test` successfully rebuilds ESM declarations and passes all 432 tests.
  - Full monorepo verification: `format:check`, `lint:root`, `lint`, `typecheck`, `turbo run build --force`, and `turbo run test --force` (437 total tests across api, worker, and contracts) all passing with exit code 0.
- **Commit Status**: Preserved in working tree (developer-controlled commits).

---

### Phase 2A Final Quality Gate — Diagnostic Safety, Path Escaping, and Checkpoint Readiness

- **Date**: 2026-11-09
- **Status**: `COMPLETED`
- **Scope**: Comprehensive security, privacy, escaping, and regression audit of Phase 2A contracts before manual checkpoint commit. Verified diagnostic message privacy model, path escaping robustness, and monorepo readiness.
- **Files Modified**:
  - `packages/contracts/src/workflow/workflow-config-validation.ts` (enhanced documentation of privacy boundaries and defensive string escaping)
  - `packages/contracts/test/workflow-config-validation.spec.ts` (added 8 comprehensive regression tests covering escaping of quotes, backslashes, newlines, control characters, unicode, brackets, punctuation, string vs numeric indices, and data non-exposure)
  - `DEVELOPMENT_LOG.md`
- **Audit Findings**:
  - **Diagnostic Privacy**: Raw configuration values (e.g. prompt text, payload literals, passwords in config values) are NOT copied into issues. However, authored property names and identifiers legitimately appear in Zod issue messages and paths (e.g. unrecognized key errors). Documentation was clarified so callers treat diagnostics as sensitive and render them as plain text.
  - **Path Formatter Escaping**: `formatValidationPath` leverages standard JSON stringification (`JSON.stringify(String(segment))`) for non-identifier string segments, safely handling double quotes (`\"`), backslashes (`\\`), newlines (`\n`), tabs (`\t`), carriage returns (`\r`), null bytes (`\u0000`), and non-ASCII Unicode (`field_🚀`).
  - **Draft Compatibility**: Structural schema allows incomplete drafts (`{ config: {} }`); configuration diagnostics remain strictly decoupled from graph topology (cycle detection, DAG reachability) and execution.
- **Verification**: `[AGENT-LOCAL]`
  - 55 Vitest runtime tests in `test/workflow-config-validation.spec.ts` passing (+8 new regression tests).
  - 440 total Vitest tests in `@flowforge/contracts` across 12 test files passing.
  - Full monorepo verification: `format:check`, `lint:root`, `lint`, `typecheck`, `turbo run build --force`, and `turbo run test --force` (445 total tests across api, worker, and contracts) all passing with exit code 0.
- **Commit Status**: Preserved in working tree (developer-controlled commits). Ready for manual checkpoint commit.

---

### Milestone 2B-A — Graph Integrity and Deterministic Topological Ordering

- **Date**: 2026-11-09
- **Status**: `COMPLETED`
- **Scope**: Create standalone framework-independent workspace package `@flowforge/workflow-core`. Implement pure, synchronous graph integrity validation and deterministic topological ordering using Kahn's algorithm with a zero-dependency binary min-heap for lexicographic tie-breaking.
- **Files Created**:
  - `packages/workflow-core/package.json`
  - `packages/workflow-core/tsconfig.json`
  - `packages/workflow-core/tsconfig.build.json`
  - `packages/workflow-core/tsconfig.test.json`
  - `packages/workflow-core/src/index.ts`
  - `packages/workflow-core/src/graph-analysis.ts`
  - `packages/workflow-core/test/graph-analysis.spec.ts`
- **Files Modified**:
  - `.github/workflows/ci.yml` (added workflow-core test typecheck step)
  - `pnpm-lock.yaml` (workspace dependency registration)
  - `README.md`
  - `DEVELOPMENT_PLAN.md`
  - `DEVELOPMENT_LOG.md`
  - `CHANGELOG.md`
- **Deliverables**:
  - `analyzeWorkflowGraph(graph: WorkflowGraph): GraphAnalysisResult`: Pure, synchronous function evaluating graph integrity and calculating deterministic topological ordering. Accepts valid `WorkflowGraph` contracts and preserves input immutability without mutation.
  - Staged Integrity-First Architecture:
    - _Stage A_: Validates node and edge ID uniqueness with exact string equality (preserving casing and punctuation).
    - _Stage B_: Validates edge referential integrity (sources and targets exist in graph). If Stage A or B detects errors, returns failure immediately and suppresses topological analysis to avoid false cycle diagnoses.
    - _Stage C_: Runs Kahn's topological sort with binary min-heap priority queue for deterministic $O((V + E) \log V)$ lexicographic tie-breaking. Detects directed cycles if processed node count is less than graph node count.
  - Diagnostic & Result Types: `GraphIntegrityIssueCode` (`'DUPLICATE_NODE_ID' | 'DUPLICATE_EDGE_ID' | 'MISSING_EDGE_SOURCE' | 'MISSING_EDGE_TARGET' | 'CYCLE_DETECTED'`), `GraphIntegrityIssue`, `GraphAnalysisSuccessResult`, `GraphAnalysisFailureResult`, `GraphAnalysisResult`. Discriminated on `success`.
  - Non-Leaking Diagnostics: Errors contain only structured paths (e.g. `['nodes', index, 'id']`, `['edges', index, 'source']`, `['edges']`), stable messages, and codes without sensitive configuration payloads.
  - Draft Compatibility: Transparently accepts draft nodes (`{ config: {} }`), empty graphs (`{ nodes: [], edges: [] }`), disconnected components, and parallel edges.
  - Excluded Semantic Boundaries: Does not evaluate single INPUT/OUTPUT counts, branch completeness, reachability, or publishability (deferred to Milestone 2B-B).
- **Verification**: `[AGENT-LOCAL]`
  - 50 Vitest runtime tests in `packages/workflow-core/test/graph-analysis.spec.ts` passing (covering empty graphs, single nodes, linear chains, branching DAGs, diamonds, disconnected components, reordering invariance, tie-breaking, parallel edges, duplicate IDs, dangling endpoints, self-loops, 2-node and multi-node cycles, immutability, draft compatibility, and compile-time type narrowing).
  - 440 Vitest tests in `@flowforge/contracts` across 12 files passing.
  - 4 Vitest tests in `@flowforge/api` across 2 files passing.
  - 1 Vitest smoke test in `@flowforge/worker` passing.
  - Total monorepo test baseline: 495 tests passing across 16 test files.
  - Full monorepo verification: `format:check`, `lint:root`, `lint`, `typecheck`, `turbo run build --force`, and `turbo run test --force` all passing with exit code 0.
- **Commit Status**: Preserved in working tree (developer-controlled commits).

---

### Milestone 2B-B — CONDITION Branch Integrity and Static Graph Reachability

- **Date**: 2026-11-09
- **Status**: `COMPLETED`
- **Scope**: Extend `@flowforge/workflow-core` with static workflow graph semantic validation (`validateWorkflowGraphSemantics`). Implemented staged integrity gating, entry/terminal presence rules, exact CONDITION branch routing checks, non-CONDITION edge outcome restrictions, and forward/reverse static reachability traversals with BFS in $\mathcal{O}(V + E)$.
- **Files Created**:
  - `packages/workflow-core/src/graph-semantics.ts`
  - `packages/workflow-core/test/graph-semantics.spec.ts`
- **Files Modified**:
  - `packages/workflow-core/src/index.ts`
  - `README.md`
  - `DEVELOPMENT_PLAN.md`
  - `DEVELOPMENT_LOG.md`
  - `CHANGELOG.md`
- **Deliverables**:
  - `validateWorkflowGraphSemantics(graph: WorkflowGraph): WorkflowGraphSemanticsResult`: Staged semantic analysis function.
    - Integrity Gating: Evaluates `analyzeWorkflowGraph(graph)` first. If structural or topological integrity issues exist, returns immediately with `stage: 'integrity'` and preserves the underlying `GraphIntegrityIssue` array.
    - Entry & Terminal Presence: Enforces at least one `INPUT` node (`MISSING_INPUT_NODE`) and at least one `OUTPUT` node (`MISSING_OUTPUT_NODE`). Suppresses secondary reachability errors when entry or terminal sets are empty.
    - CONDITION Branch Rules: Strictly requires exactly one `TRUE` branch and one `FALSE` branch on every `CONDITION` node. Emits `CONDITION_TRUE_BRANCH_MISSING`, `CONDITION_FALSE_BRANCH_MISSING`, `CONDITION_OUTCOME_DUPLICATE` (for repeated outcomes), `CONDITION_EDGE_OUTCOME_MISSING` (for unlabeled edges), and `CONDITION_EXTRA_OUTGOING_EDGE` (for more than 2 outgoing edges).
    - Non-Condition Outcomes: Forbids `conditionOutcome` metadata on edges originating from non-CONDITION nodes (`NON_CONDITION_EDGE_OUTCOME`).
    - Static Forward Reachability: Verifies every node is reachable from at least one `INPUT` node via forward BFS along directed edges (`UNREACHABLE_FROM_INPUT`).
    - Static Reverse Reachability: Verifies every node can reach at least one `OUTPUT` node via reverse BFS along directed edges (`CANNOT_REACH_OUTPUT`).
  - Diagnostic & Result Types: `WorkflowGraphSemanticIssueCode`, `WorkflowGraphSemanticIssue`, `WorkflowGraphSemanticsSuccessResult`, `WorkflowGraphSemanticsIntegrityFailureResult`, `WorkflowGraphSemanticsSemanticFailureResult`, `WorkflowGraphSemanticsResult`. Discriminated on `success` and `stage`.
  - Pure Function Boundary: Synchronous, deterministic, side-effect-free, preserves input immutability, and operates on draft nodes (`config: {}`). Static reachability is decoupled from runtime condition evaluation, join scheduling, and publication snapshotting.
- **Verification**: `[AGENT-LOCAL]`
  - 53 Vitest runtime tests in `packages/workflow-core/test/graph-semantics.spec.ts` passing (covering positive topologies, condition branch variations, entry/terminal presence, forward/reverse reachability, integrity gating, immutability, boundary checks, and compile-time type narrowing).
  - 103 total Vitest tests in `@flowforge/workflow-core` across 2 test files passing.
  - 440 Vitest tests in `@flowforge/contracts` across 12 files passing.
  - 4 Vitest tests in `@flowforge/api` across 2 files passing.
  - 1 Vitest smoke test in `@flowforge/worker` passing.
  - Total monorepo test baseline: 548 tests passing across 17 test files.
  - Full monorepo verification: `format:check`, `lint:root`, `lint`, `typecheck`, `turbo run build --force`, and `turbo run test --force` all passing with exit code 0.
- **Commit Status**: Preserved in working tree (developer-controlled commits).

---

### Milestone 2B-C1 — Static Node-Output Reference Integrity and DAG Ancestry

- **Date**: 2026-11-09
- **Status**: `COMPLETED`
- **Scope**: Extend `@flowforge/workflow-core` with static node-output reference validation (`validateWorkflowNodeOutputReferences`). Implemented staged prerequisite validation (graph integrity Stage 1, node configuration validity Stage 2), typed extraction of approved reference-bearing positions without recursive JSON scanning, and strict reverse DAG ancestry verification via reverse BFS.
- **Files Created**:
  - `packages/workflow-core/src/node-output-references.ts`
  - `packages/workflow-core/test/node-output-references.spec.ts`
- **Files Modified**:
  - `packages/workflow-core/src/index.ts`
  - `README.md`
  - `DEVELOPMENT_PLAN.md`
  - `DEVELOPMENT_LOG.md`
  - `CHANGELOG.md`
- **Deliverables**:
  - `validateWorkflowNodeOutputReferences(graph: WorkflowGraph): WorkflowNodeOutputReferenceValidationResult`: Staged static reference analysis function.
    - Stage 1 (Integrity Gating): Reuses `analyzeWorkflowGraph(graph)`. If structural or topological integrity issues exist, returns immediately with `stage: 'integrity'` and preserves underlying `GraphIntegrityIssue` array without emitting speculative lineage errors.
    - Stage 2 (Configuration Gating): Reuses `validateWorkflowNodeConfigs(graph)` from `@flowforge/contracts`. If any configuration is incomplete or malformed, returns immediately with `stage: 'configuration'` and preserves `WorkflowNodeConfigValidationIssue` array without scanning arbitrary draft JSON.
    - Stage 3 (Node-Output Reference Checks): Traverses approved typed binding positions (`TRANSFORM` json_pick source, json_set value, template_string reference segments, math_op left/right; `CONDITION` left and right; `LLM` prompt reference; `MCP_TOOL` arguments; `OUTPUT` payloadMapping). Literal JSON objects and strings are never parsed or scanned recursively.
    - Reference Lineage Invariants:
      - Rule A (Existence): Emits `NODE_OUTPUT_REFERENCE_NOT_FOUND` if target node does not exist in graph.
      - Rule B (Self-Reference): Emits `NODE_OUTPUT_REFERENCE_SELF` if target node matches consumer ID.
      - Rule C (Strict Ancestry): Emits `NODE_OUTPUT_REFERENCE_NOT_UPSTREAM` if target node is not reachable via reverse DAG traversal.
  - Architectural Boundaries & Limitations:
    - Static ancestry guarantees directed path connectivity in the DAG, but does not guarantee runtime value availability when conditional branches (`CONDITION` TRUE/FALSE) skip paths.
    - Trigger input references (`source: 'input'`) are recognized and deferred to Milestone 2B-C2.
    - Complexity: Reverse adjacency build is $O(V + E)$; ancestor traversal across $K$ referencing consumers bounded by $O(V + E + K(V + E) + R)$.
- **Verification**: `[AGENT-LOCAL]`
  - 49 Vitest runtime tests in `packages/workflow-core/test/node-output-references.spec.ts` passing (covering empty graphs, all node kinds, binding positions, atomic dot IDs, literal isolation, deferred input references, conditional merge branches, frozen graphs, missing targets, self references, downstream/sibling references, topological non-ancestors, prerequisite failures, and TypeScript narrowing).
  - 152 total Vitest tests in `@flowforge/workflow-core` across 3 test files passing.
  - 440 Vitest tests in `@flowforge/contracts` across 12 files passing.
  - 4 Vitest tests in `@flowforge/api` across 2 files passing.
  - 1 Vitest smoke test in `@flowforge/worker` passing.
  - Total monorepo test baseline: 597 tests passing across 18 test files.
- **Commit Status**: Preserved in working tree (developer-controlled commits).

---

### Milestone 2B-C2 — INPUT Field Reference Scope and Static Validation

- **Date**: 2026-11-09
- **Status**: `COMPLETED`
- **Scope**: Extend `@flowforge/workflow-core` with static trigger input reference validation (`validateWorkflowInputReferences`). Implemented staged prerequisite validation (graph integrity Stage 1, node configuration validity Stage 2), unified workflow-level INPUT field namespace indexing, exact case-sensitive field resolution, and missing/ambiguous field diagnostics.
- **Files Created**:
  - `packages/workflow-core/src/input-references.ts`
  - `packages/workflow-core/test/input-references.spec.ts`
- **Files Modified**:
  - `packages/workflow-core/src/index.ts`
  - `README.md`
  - `DEVELOPMENT_PLAN.md`
  - `DEVELOPMENT_LOG.md`
  - `CHANGELOG.md`
- **Deliverables**:
  - `validateWorkflowInputReferences(graph: WorkflowGraph): WorkflowInputReferenceValidationResult`: Staged static input reference analysis function.
    - Stage 1 (Integrity Gating): Reuses `analyzeWorkflowGraph(graph)` to verify identifier uniqueness, edge referential integrity, and acyclicity.
    - Stage 2 (Configuration Gating): Reuses `validateWorkflowNodeConfigs(graph)` from `@flowforge/contracts` to ensure all configurations conform to their schemas before inspecting references.
    - Stage 3 (Input Reference Scope): Resolves references against a workflow-wide input namespace built across all configured `INPUT` nodes:
      - Field Occurrence Index: Map of exact case-sensitive field names to declaration counts across all `INPUT` nodes.
      - Rule A (Missing Declaration): Emits `INPUT_REFERENCE_FIELD_NOT_FOUND` if a referenced field has 0 declarations across all `INPUT` nodes.
      - Rule B (Ambiguous Duplicate): Emits `INPUT_REFERENCE_FIELD_AMBIGUOUS` if a referenced field has $> 1$ declarations across multiple `INPUT` nodes.
      - Unreferenced duplicates do not trigger errors.
      - Static resolution does not require graph ancestry between the declaring `INPUT` node and the consumer node.
    - Approved reference-bearing positions traversed: `TRANSFORM` json_pick source, json_set value, template_string reference segments, math_op left/right; `CONDITION` left and right; `LLM` prompt reference; `MCP_TOOL` arguments; `OUTPUT` payloadMapping. Literal JSON, prompt text, and fallback values are never scanned.
  - Diagnostic & Result Types: `InputReferenceIssueCode`, `InputReferenceIssue`, `WorkflowInputReferenceSuccessResult`, `WorkflowInputReferenceIntegrityFailureResult`, `WorkflowInputReferenceConfigurationFailureResult`, `WorkflowInputReferenceFailureResult`, `WorkflowInputReferenceValidationResult`.
  - Algorithmic Complexity: Stage 3 runs in $\mathcal{O}(V + F + R)$ linear time with expected $\mathcal{O}(1)$ map lookups, where $F$ is declared fields and $R$ is total references.
- **Verification**: `[AGENT-LOCAL]`
  - 63 Vitest runtime tests in `packages/workflow-core/test/input-references.spec.ts` passing (covering positive references, missing fields, ambiguous multi-INPUT declarations, matching/different types, array order independence, literal isolation, prerequisite gating, frozen immutability, determinism, and TypeScript type narrowing).
  - 215 total Vitest tests in `@flowforge/workflow-core` across 4 test files passing.
  - 440 Vitest tests in `@flowforge/contracts` across 12 files passing.
  - 4 Vitest tests in `@flowforge/api` across 2 files passing.
  - 1 Vitest smoke test in `@flowforge/worker` passing.
  - Total monorepo test baseline: 660 tests passing across 19 test files.
- **Commit Status**: Preserved in working tree (developer-controlled commits).

---

### Milestone 2B-D1 — INPUT/OUTPUT Entry and Terminal Topology Validation

- **Date**: 2026-11-09
- **Status**: `COMPLETED`
- **Scope**: Extend `@flowforge/workflow-core` with entry/terminal boundary topology validation (`validateWorkflowEntryExitTopology`). Implemented staged prerequisite validation (reusing `validateWorkflowGraphSemantics` to handle integrity and semantics errors), zero-indegree validation for `INPUT` nodes (`INPUT_HAS_INCOMING_EDGE`), zero-outdegree validation for `OUTPUT` nodes (`OUTPUT_HAS_OUTGOING_EDGE`), multi-input and multi-output topology support, and compound violation handling.
- **Files Created**:
  - `packages/workflow-core/src/entry-exit-topology.ts`
  - `packages/workflow-core/test/entry-exit-topology.spec.ts`
- **Files Modified**:
  - `packages/workflow-core/src/index.ts`
  - `README.md`
  - `DEVELOPMENT_PLAN.md`
  - `DEVELOPMENT_LOG.md`
  - `CHANGELOG.md`
- **Deliverables**:
  - `validateWorkflowEntryExitTopology(graph: WorkflowGraph): WorkflowEntryExitTopologyResult`: Staged entry/terminal boundary analysis function.
    - Stage Gating (Integrity & Semantics): Reuses `validateWorkflowGraphSemantics(graph)` directly.
      - If graph integrity fails, returns `{ success: false, stage: 'integrity', issues: GraphIntegrityIssue[] }`.
      - If graph semantics fails, returns `{ success: false, stage: 'semantics', issues: WorkflowGraphSemanticIssue[] }`.
      - Avoids redundant topological sorting while guaranteeing structural acyclicity and basic semantic sanity.
    - Stage 3 Entry/Terminal Boundary Topology Rules:
      - Rule A (Zero-Indegree INPUT): Every node with `type: 'INPUT'` must have zero incoming edges ($\text{indegree} = 0$). Offending edges emit `INPUT_HAS_INCOMING_EDGE` targeting `['edges', edgeIndex, 'target']`.
      - Rule B (Zero-Outdegree OUTPUT): Every node with `type: 'OUTPUT'` must have zero outgoing edges ($\text{outdegree} = 0$). Offending edges emit `OUTPUT_HAS_OUTGOING_EDGE` targeting `['edges', edgeIndex, 'source']`.
      - Compound Violations: An edge directly linking `OUTPUT` to `INPUT` (`OUTPUT -> INPUT`) emits two distinct issues in deterministic order: `OUTPUT_HAS_OUTGOING_EDGE` at `['edges', edgeIndex, 'source']`, followed by `INPUT_HAS_INCOMING_EDGE` at `['edges', edgeIndex, 'target']`.
    - Multiple Nodes Support: Workflows with multiple entry `INPUT` nodes and multiple terminal `OUTPUT` nodes are supported cleanly.
    - Invariant & Compatibility Boundary: `validateWorkflowGraphSemantics` remains unchanged and permissive of non-terminal OUTPUTs or incoming INPUT edges when reachability holds. `validateWorkflowEntryExitTopology` provides the strict boundary contract required for execution.
    - Success Payload: On success, returns `{ success: true, issues: [], topologicalNodeIds: string[] }`, preserving the deterministic topological sort order from the semantic prerequisite analysis.
  - Diagnostic & Result Types: `WorkflowEntryExitTopologyIssueCode`, `WorkflowEntryExitTopologyIssue`, `WorkflowEntryExitTopologySuccessResult`, `WorkflowEntryExitTopologyIntegrityFailureResult`, `WorkflowEntryExitTopologySemanticFailureResult`, `WorkflowEntryExitTopologyFailureResult`, `WorkflowEntryExitTopologyResult`.
  - Algorithmic Complexity: $\mathcal{O}(V + E)$ linear time after semantic gating.
- **Verification**: `[AGENT-LOCAL]`
  - 47 Vitest runtime tests in `packages/workflow-core/test/entry-exit-topology.spec.ts` passing (covering valid single/multi-entry/exit graphs, incoming edges on INPUT, outgoing edges on OUTPUT, compound direct edges, prerequisite failure preservation, frozen immutability, determinism, and TypeScript type narrowing).
  - 262 total Vitest tests in `@flowforge/workflow-core` across 5 test files passing.
  - 440 Vitest tests in `@flowforge/contracts` across 12 files passing.
  - 4 Vitest tests in `@flowforge/api` across 2 files passing.
  - 1 Vitest smoke test in `@flowforge/worker` passing.
  - Total monorepo test baseline: 707 tests passing across 20 test files.
- **Commit Status**: Preserved in working tree (developer-controlled commits).

---

### Milestone 2B-D2 — Branch-Conditioned Node-Output Path Coverage Analysis

- **Date**: 2026-11-09
- **Status**: `COMPLETED`
- **Scope**: Extend `@flowforge/workflow-core` with branch-conditioned node-output path coverage analysis (`analyzeWorkflowNodeOutputPathCoverage`). Implemented staged prerequisite gating (Stage 1 reusing `validateWorkflowEntryExitTopology`, Stage 2 reusing `validateWorkflowNodeOutputReferences`), static graph path-dominance analysis relative to all workflow INPUT entrypoints, producer-exclusion forward BFS reachability ($O(V + E + R + P(V + E))$), occurrence-level advisory control-flow findings (`NODE_OUTPUT_REFERENCE_NOT_ON_ALL_INPUT_PATHS`), and multi-input root support.
- **Files Created**:
  - `packages/workflow-core/src/node-output-path-coverage.ts`
  - `packages/workflow-core/test/node-output-path-coverage.spec.ts`
- **Files Modified**:
  - `packages/workflow-core/src/index.ts`
  - `packages/workflow-core/src/node-output-references.ts`
  - `README.md`
  - `DEVELOPMENT_PLAN.md`
  - `DEVELOPMENT_LOG.md`
  - `CHANGELOG.md`
- **Deliverables**:
  - `analyzeWorkflowNodeOutputPathCoverage(graph: WorkflowGraph): WorkflowNodeOutputPathCoverageResult`: Staged branch-conditioned path coverage analyzer.
    - Stage 1 Prerequisite Gating: Reuses `validateWorkflowEntryExitTopology(graph)` directly. Preserves integrity (`stage: 'integrity'`), semantics (`stage: 'semantics'`), and boundary topology (`stage: 'entry_exit'`) failure diagnostics without speculative evaluation.
    - Stage 2 Prerequisite Gating: Reuses `validateWorkflowNodeOutputReferences(graph)`. Preserves node configuration (`stage: 'configuration'`) and reference lineage (`stage: 'references'`) diagnostics without speculative evaluation.
    - Stage 3 Path Dominance Analysis:
      - Path Dominance Definition: Producer node $P$ dominates consumer node $C$ relative to workflow INPUT entrypoints if every directed path beginning at ANY `INPUT` node and ending at $C$ contains $P$.
      - Producer-Exclusion Algorithm: For each distinct referenced producer $P$, performs forward BFS traversal starting from all `INPUT` nodes except $P$. If $C$ is reached without $P$, emits an advisory finding for that reference.
      - Intra-call Reachability Caching: Computes and caches reachability sets per distinct producer $P$ ($O(V + E)$ per producer, bounded by $P(V + E)$).
      - Occurrence-Level Diagnostic Preservation: Generates findings per reference occurrence without collapsing or sorting messages by text.
      - Advisory Nature: Findings represent control-flow branching risks, NOT hard structural errors or publication blockers. Returns `{ success: true, issues: [], findings: [...] }` without speculative readiness verdicts (`isPublishable`, `canRun`).
  - Diagnostic & Result Types: `NodeOutputPathCoverageFindingCode`, `NodeOutputPathCoverageFinding`, `WorkflowNodeOutputPathCoverageSuccessResult`, `WorkflowNodeOutputPathCoverageIntegrityFailureResult`, `WorkflowNodeOutputPathCoverageSemanticFailureResult`, `WorkflowNodeOutputPathCoverageEntryExitFailureResult`, `WorkflowNodeOutputPathCoverageConfigurationFailureResult`, `WorkflowNodeOutputPathCoverageReferencesFailureResult`, `WorkflowNodeOutputPathCoverageResult`.
  - Algorithmic Complexity: $\mathcal{O}(V + E + R + P(V + E))$ for the path coverage pass, with space complexity bounded by $\mathcal{O}(V + E + PV)$.
- **Verification**: `[AGENT-LOCAL]`
  - 60 Vitest runtime tests in `packages/workflow-core/test/node-output-path-coverage.spec.ts` passing (covering dominating linear pipelines, shared branch producers, branch-confined references, multiple inputs/outputs, conditional merges, optional side paths, distinct producers, occurrence preservation, prerequisite failures, determinism, frozen immutability, and TypeScript discriminated union narrowing).
  - 322 total Vitest tests in `@flowforge/workflow-core` across 6 test files passing.
  - 440 Vitest tests in `@flowforge/contracts` across 12 files passing.
  - 4 Vitest tests in `@flowforge/api` across 2 files passing.
  - 1 Vitest smoke test in `@flowforge/worker` passing.
  - Total monorepo test baseline: 767 tests passing across 21 test files.
- **Commit Status**: Preserved in working tree (developer-controlled commits).

---

### Milestone 2B-E — Unified Static Workflow Publish-Readiness Assessment

- **Date**: 2026-11-09
- **Status**: `COMPLETED`
- **Scope**: Extend `@flowforge/workflow-core` with unified static workflow publish-readiness assessment (`validateWorkflowPublishReadiness`). Implemented a 5-stage validation pipeline on untrusted unknown inputs: Stage 1 structural schema parsing via `WorkflowGraphSchema.safeParse(input)` (safely sanitizing paths to `string | number` without leaking raw input payloads or `ZodError` instances), Stage 2 graph integrity, semantics, and boundary topology via `validateWorkflowEntryExitTopology`, Stage 3 node configuration validation via `validateWorkflowNodeConfigs`, Stage 4 static reference validation combining `validateWorkflowNodeOutputReferences` and `validateWorkflowInputReferences` without early-halting, and Stage 5 static path coverage advisories via `analyzeWorkflowNodeOutputPathCoverage`. Emits discriminated public statuses (`blocked`, `checks_passed_with_advisories`, `checks_passed`), stage-tagged blocking issues, and non-blocking advisories. Decoupled from database persistence, authorization, publishing endpoints, and runtime execution. Phase 2B is feature-complete.
- **Files Created**:
  - `packages/workflow-core/src/publish-readiness.ts`
  - `packages/workflow-core/test/publish-readiness.spec.ts`
- **Files Modified**:
  - `packages/workflow-core/src/index.ts`
  - `README.md`
  - `DEVELOPMENT_PLAN.md`
  - `DEVELOPMENT_LOG.md`
  - `CHANGELOG.md`
- **Deliverables**:
  - `validateWorkflowPublishReadiness(input: unknown): WorkflowPublishReadinessResult`: Pure static readiness gateway orchestrating the 5-stage validation pipeline.
    - Stage 1 (Structure): Parses untrusted payload with `WorkflowGraphSchema.safeParse(input)`. If malformed, halts immediately returning `status: 'blocked'` with `stage: 'structure'` diagnostic issues.
    - Stage 2 (Topology & Semantics): Reuses `validateWorkflowEntryExitTopology(graph)` directly. Preserves structural integrity (`stage: 'integrity'`), branch semantics / reachability (`stage: 'semantics'`), and entry/terminal boundary (`stage: 'entry_exit'`) failure diagnostics without speculative evaluation.
    - Stage 3 (Configuration): Reuses `validateWorkflowNodeConfigs(graph)` from `@flowforge/contracts`. If any configured node violates its typed schema, halts immediately returning `status: 'blocked'` with `stage: 'configuration'` issues.
    - Stage 4 (Static References): Runs both `validateWorkflowNodeOutputReferences(graph)` and `validateWorkflowInputReferences(graph)` independently. If either or both fail, halts returning `status: 'blocked'` with aggregated issues in deterministic sequence (`stage: 'node_output_references'` followed by `stage: 'input_references'`).
    - Stage 5 (Path Coverage Advisories): Runs `analyzeWorkflowNodeOutputPathCoverage(graph)`. If advisory path-dominance findings exist, returns `status: 'checks_passed_with_advisories'` with populated `advisories` and `topologicalNodeIds` (`blockingIssues: []`). If zero findings exist, returns `status: 'checks_passed'` with empty `blockingIssues` and `advisories`.
  - Public Types: `WorkflowPublishReadinessStatus`, `WorkflowStructuralIssue`, `WorkflowIntegrityBlockingIssue`, `WorkflowSemanticBlockingIssue`, `WorkflowEntryExitBlockingIssue`, `WorkflowConfigurationBlockingIssue`, `WorkflowNodeOutputReferenceBlockingIssue`, `WorkflowInputReferenceBlockingIssue`, `WorkflowPublishReadinessBlockingIssue`, `WorkflowPublishReadinessAdvisory`, `WorkflowPublishReadinessBlockedResult`, `WorkflowPublishReadinessPassedWithAdvisoriesResult`, `WorkflowPublishReadinessPassedResult`, `WorkflowPublishReadinessResult`.
  - Pure Function Boundary: Accepts `unknown` input, performs no side effects, does not mutate inputs, and maintains complete decoupling from database persistence, publishing endpoints, worker dispatch, and runtime execution.
- **Verification**: `[AGENT-LOCAL]`
  - 67 Vitest runtime tests in `packages/workflow-core/test/publish-readiness.spec.ts` passing (covering Stage 1 structural failures, Stage 2 topology/semantic failures, Stage 3 configuration failures, Stage 4 reference failures, dual reference failure aggregation, Stage 5 advisory outcomes, pristine passed outcomes, untrusted payload types, determinism, frozen immutability, and TypeScript discriminated union narrowing).
  - 389 total Vitest tests in `@flowforge/workflow-core` across 7 test files passing.
  - 440 Vitest tests in `@flowforge/contracts` across 12 files passing.
  - 4 Vitest tests in `@flowforge/api` across 2 files passing.
  - 1 Vitest smoke test in `@flowforge/worker` passing.
  - Total monorepo test baseline: 834 tests passing across 22 test files.
- **Commit Status**: Preserved in working tree (developer-controlled commits).

---

### Milestone 2C-A — PostgreSQL Database Package Foundation and Prisma Domain Schema

- **Status**: `COMPLETED`
- **Scope**: Establish standalone `@flowforge/database` workspace package, configure Prisma 7 toolchain with provider-only datasource and dynamic `prisma.config.ts`, generate NodeNext ESM client, implement 10 domain models with strict referential constraints and search indexes, implement 5 enums, implement client factory `createPrismaClient(options)` with zero-connection import safety and sanitized error handling, export domain types and client, and provide comprehensive unit tests with zero-connection safety and offline operation when `DATABASE_URL` is unset.
- **Files Created**:
  - `packages/database/package.json`
  - `packages/database/tsconfig.json`
  - `packages/database/tsconfig.build.json`
  - `packages/database/tsconfig.test.json`
  - `packages/database/prisma.config.ts`
  - `packages/database/.env.example`
  - `packages/database/prisma/schema.prisma`
  - `packages/database/src/client.ts`
  - `packages/database/src/index.ts`
  - `packages/database/test/client.spec.ts`
- **Files Modified**:
  - `pnpm-workspace.yaml` (added `@prisma/engines` and `prisma` to `allowBuilds`)
  - `eslint.config.mjs` (added `**/src/generated/**` to ESLint ignores)
  - `.prettierignore` (added `packages/database/src/generated`)
  - `.github/workflows/ci.yml` (added `db:validate` and `typecheck:test` for database)
  - `README.md`
  - `DEVELOPMENT_PLAN.md`
  - `DEVELOPMENT_LOG.md`
  - `CHANGELOG.md`
  - `ARCHITECTURE.md`
- **Deliverables**:
  - Standalone Package Architecture: `@flowforge/database` using NodeNext ESM module resolution with `"rewriteRelativeImportExtensions": true`.
  - Prisma 7 Offline Configuration: Provider-only datasource in `schema.prisma` (`datasource db { provider = "postgresql" }`) paired with dynamic config loading in `prisma.config.ts` via `import { defineConfig } from 'prisma/config'`. Uses `process.env.DATABASE_URL` instead of `env("DATABASE_URL")` so `prisma validate`, `prisma generate`, compilation, and unit tests succeed completely offline when `DATABASE_URL` is unset.
  - Client Generator: `provider = "prisma-client"` with explicit output directory `./src/generated/client`, generating NodeNext ESM imports with `.ts` relative extensions rewritten to `.js` upon `tsc` compilation.
  - Domain Models (10):
    - `User`: Primary identifier (`uuid`), unique `email`, optional `name`, timestamps, with relations to memberships, authored workflows, and assigned/actioned approvals.
    - `Workspace`: Multi-tenant root with unique `slug`, timestamps, and cascading relations to members, workflows, and executions.
    - `WorkspaceMember`: Multi-tenancy membership join model with `[workspaceId, userId]` unique constraint, `WorkspaceRole` enum (`OWNER`, `ADMIN`, `MEMBER`), and index on `userId`.
    - `Workflow`: Workflow definition metadata scoped to `workspaceId` with mutable `draftGraph Json?`, foreign keys to workspace (`onDelete: Restrict`) and creator user (`onDelete: Restrict`), versions relation, and executions relation.
    - `WorkflowVersion`: Immutable published workflow snapshot with `[workflowId, versionNumber]` unique constraint, `definition Json` snapshot, foreign key to workflow (`onDelete: Restrict`), and executions relation. Draft ambiguity eliminated: all rows represent published immutable versions.
    - `Execution`: Workflow execution instance tracking `ExecutionStatus` (`PENDING`, `RUNNING`, `PAUSED`, `WAITING_FOR_APPROVAL`, `COMPLETED`, `FAILED`, `CANCELLED`), trigger type, JSON input/output/error payloads, execution timestamps, and strict referential constraints `onDelete: Restrict` on `Workspace`, `Workflow`, and `WorkflowVersion` to prevent deletion of parent entities while executions exist.
    - `NodeExecution`: Granular node-level execution tracking with `NodeExecutionStatus` (`PENDING`, `RUNNING`, `WAITING_FOR_APPROVAL`, `COMPLETED`, `FAILED`, `SKIPPED`, `CANCELLED`), `attempt Int @default(1)` tracking current attempt count, `[executionId, nodeId]` unique constraint, JSON payloads, and timestamps.
    - `ExecutionEvent`: Append-only execution audit log with sequential ordering unique constraint `@@unique([executionId, sequence])`, event type string, and JSON payload.
    - `ApprovalRequest`: Human approval gate record tracking `ApprovalStatus` (`PENDING`, `APPROVED`, `REJECTED`, `EXPIRED`, `CANCELLED`), prompt string, assigned/actioned user references (`onDelete: SetNull`), action payload JSON, expiration timestamps, and search indexes.
    - `OutboxEvent`: Transactional outbox event store for reliable at-least-once asynchronous event publishing with `OutboxStatus` (`PENDING`, `PROCESSING`, `PROCESSED`, `FAILED`), retry count, error tracking, unique `idempotencyKey String? @unique`, and index on `[status, nextRetryAt]`.
  - Database Enums (5): `WorkspaceRole`, `ExecutionStatus`, `NodeExecutionStatus`, `ApprovalStatus`, `OutboxStatus`.
  - Client Factory: `createPrismaClient(options)` using `@prisma/adapter-pg`. Importing the package or factory does not establish an eager network connection. Throws descriptive error without credential leakage if connection string is missing.
  - Public Module Exports: Re-exports `PrismaClient`, `Prisma` namespace, 5 enums, 10 model types, and `createPrismaClient` directly from generated client ESM output.
- **Verification**: `[AGENT-LOCAL]`
  - 19 Vitest unit tests in `packages/database/test/client.spec.ts` passing (testing exports, enums, factory options, environment variable fallback, missing connection string error, sanitized error messages without credential leakage, model delegates, typed domain shapes, and schema invariants/referential retention).
  - Node ESM runtime smoke test: `node --input-type=module -e "import('./packages/database/dist/index.js')"` verified clean ESM import without warnings.
  - Turborepo workspace test pipeline (`pnpm exec turbo run test --force`) passing:
    - `@flowforge/contracts`: 440 tests passing (12 files)
    - `@flowforge/workflow-core`: 389 tests passing (7 files)
    - `@flowforge/database`: 19 tests passing (1 file)
    - `@flowforge/api`: 4 tests passing (2 files)
    - `@flowforge/worker`: 1 test passing (1 file)
    - Monorepo total: 853 tests passing across 23 test files.
  - Full quality gate: `pnpm run format:check`, `pnpm run lint:root`, `pnpm run lint`, `pnpm run typecheck`, and all `typecheck:test` suites passing with exit code 0.
- **Commit Status**: Preserved in working tree (developer-controlled commits).

---

### Milestone 2C-B — Initial PostgreSQL Migration, Disposable Database Harness, and Live Integration Tests

- **Status**: `COMPLETED`
- **Scope**: Generate, review, and apply the initial Prisma migration (`20261110151711_init`) to a disposable PostgreSQL database; provide a root Docker Compose environment; implement a live integration test suite validating PostgreSQL-enforced constraints, unique indexes, referential retention rules, JSONB round-tripping, and outbox polling; implement strict safety guard preventing test execution against non-disposable databases; keep offline unit tests 100% database-independent; integrate migration deployment and live integration tests into CI.
- **Files Created**:
  - `docker-compose.yml` (Docker Compose configuration with `postgres:17-alpine`, strictly bound to loopback `127.0.0.1:5432:5432`, healthcheck `pg_isready`, and persistent volume `flowforge_postgres_data`)
  - `infra/docker/init-databases.sh` (POSIX initialization script provisioning isolated `flowforge_dev` and `flowforge_test` databases)
  - `packages/database/prisma/migrations/20261110151711_init/migration.sql` (Initial migration SQL: 10 tables, 5 enums, composite unique constraints, indexes, foreign keys)
  - `packages/database/src/safety.ts` (Strict test database safety guard: `assertTestDatabaseUrl`, `getTestDatabaseUrl`, `verifyLiveTestDatabaseIdentity`)
  - `packages/database/vitest.config.ts` (Offline unit test config explicitly excluding `test/integration/**`)
  - `packages/database/vitest.integration.config.ts` (Live integration test config targeting `test/integration/**/*.spec.ts` with 30s timeouts)
  - `packages/database/test/safety-guard.spec.ts` (Comprehensive 22-test offline unit test suite for safety guard rejection and acceptance rules)
  - `packages/database/test/integration/live-schema.spec.ts` (Comprehensive 12-test live integration test suite against disposable PostgreSQL)
- **Files Modified**:
  - `packages/database/package.json` (added `db:migrate:dev`, `db:migrate:deploy`, `db:migrate:status`, and `test:integration` scripts)
  - `packages/database/src/index.ts` (re-exported safety guard utilities)
  - `packages/database/.env.example` (documented `DATABASE_URL` and `FLOWFORGE_TEST_DATABASE_URL` on port 5432)
  - `.github/workflows/ci.yml` (added `services.postgres` container, automated `db:migrate:deploy` and `test:integration` steps)
  - `README.md` (documented Docker Compose setup, migration commands, live testing, referential retention invariants, safety guards, and ORM service boundaries)
  - `DEVELOPMENT_PLAN.md` (updated Milestone 2C-B status and deliverables)
  - `DEVELOPMENT_LOG.md` (recorded Milestone 2C-B completion and verification evidence)
  - `CHANGELOG.md` (logged initial migration, Docker harness, safety guard, and integration test suite)
- **Deliverables**:
  - Root Docker Compose Harness (`docker-compose.yml`): Service `postgres` using `postgres:17-alpine`, bound strictly to loopback `127.0.0.1:5432:5432` to avoid external interface exposure, with healthcheck `pg_isready -U postgres -d flowforge`, persistent volume `flowforge_postgres_data`, and initialization scripts mounted from `./infra/docker`.
  - Database Provisioning (`infra/docker/init-databases.sh`): Script automatically creating separate, isolated databases `flowforge_dev` and `flowforge_test` with `GRANT ALL PRIVILEGES` to user `postgres`.
  - Initial Prisma Migration (`prisma/migrations/20261110151711_init/migration.sql`):
    - 5 Native PostgreSQL Enums: `WorkspaceRole` ('OWNER', 'ADMIN', 'MEMBER'), `ExecutionStatus` ('PENDING', 'RUNNING', 'PAUSED', 'WAITING_FOR_APPROVAL', 'COMPLETED', 'FAILED', 'CANCELLED'), `NodeExecutionStatus` ('PENDING', 'RUNNING', 'WAITING_FOR_APPROVAL', 'COMPLETED', 'FAILED', 'SKIPPED', 'CANCELLED'), `ApprovalStatus` ('PENDING', 'APPROVED', 'REJECTED', 'EXPIRED', 'CANCELLED'), `OutboxStatus` ('PENDING', 'PROCESSING', 'PROCESSED', 'FAILED').
    - 10 Domain Tables: `User`, `Workspace`, `WorkspaceMember`, `Workflow`, `WorkflowVersion`, `Execution`, `NodeExecution`, `ExecutionEvent`, `ApprovalRequest`, `OutboxEvent`.
    - Strict Referential Actions:
      - `ON DELETE RESTRICT`: Protects `Workflow` from workspace deletion, `WorkflowVersion` from workflow deletion, `Execution` from workspace/workflow/workflowVersion deletion, and author `User` from deletion while owning workflows.
      - `ON DELETE CASCADE`: Cleans up execution children (`NodeExecution`, `ExecutionEvent`, `ApprovalRequest`) upon execution deletion, and workspace memberships upon workspace/user deletion.
      - `ON DELETE SET NULL`: Preserves `ApprovalRequest` audit records when assigned or actioning users are deleted, setting `assignedToUserId` or `actionedByUserId` to NULL.
    - Unique Composite Indexes: `WorkspaceMember(workspaceId, userId)`, `WorkflowVersion(workflowId, versionNumber)`, `NodeExecution(executionId, nodeId)`, `ExecutionEvent(executionId, sequence)`, `OutboxEvent(idempotencyKey)`.
    - Polling and Query Indexes: `OutboxEvent(status, nextRetryAt)`, `OutboxEvent(aggregateType, aggregateId)`, `Execution(workspaceId, status)`, `Execution(workflowId)`, `Execution(workflowVersionId)`, `NodeExecution(executionId, status)`, `ApprovalRequest(executionId)`, `ApprovalRequest(nodeExecutionId)`, `ApprovalRequest(status)`, `ApprovalRequest(assignedToUserId)`.
  - Verified Migration Deployment:
    - `prisma migrate dev` applied migration to `flowforge_dev`. `prisma migrate status` reported database schema up to date.
    - `prisma migrate deploy` deployed migration to clean `flowforge_test`. Re-running `migrate deploy` confirmed idempotency ("No pending migrations to apply").
  - Test Database Safety Guard (`packages/database/src/safety.ts`):
    - Strict Variable Policy: Strictly requires `FLOWFORGE_TEST_DATABASE_URL` for live integration testing; never silently falls back to `DATABASE_URL`.
    - Target URL Validation (`assertTestDatabaseUrl`): Enforces exact database name `flowforge_test` (substring matching rejected), approved local/CI hosts (`localhost`, `127.0.0.1`, `postgres`), explicit port (5432), and rejects malformed URLs, unknown hosts, unexpected database names, and illegal characters.
    - Server Identity Verification (`verifyLiveTestDatabaseIdentity`): Queries `SELECT current_database(), current_user, version(), inet_server_port();` asserting `current_database === 'flowforge_test'` before any write occurs.
    - 22 dedicated offline unit tests (`packages/database/test/safety-guard.spec.ts`) validating all rejection and acceptance cases.
  - Live Schema Integration Test Suite (`packages/database/test/integration/live-schema.spec.ts`):
    - 12 comprehensive live integration tests passing:
      1. Active PostgreSQL raw connection and safety guard verification.
      2. Non-test and non-local URL rejection by safety guard.
      3. User and Workspace unique constraints (`P2002` on duplicate email/slug).
      4. Compound `WorkspaceMember(workspaceId, userId)` uniqueness (`P2002`) and foreign key validation (`P2003`).
      5. Workflow mutable `draftGraph` JSONB update and `WorkflowVersion` immutable snapshot creation with sequential `versionNumber`s.
      6. Duplicate `([workflowId, versionNumber])` rejection (`P2002`).
      7. Restrictive deletion of `Workflow` with versions (`P2003`/`P2039`), `Workspace` with workflows (`P2003`/`P2039`), and author `User` (`P2003`/`P2039`).
      8. Execution creation, complex JSONB round-tripping (`input`, `output`, `error`), invalid foreign key rejection (`P2003`), and `Restrict` foreign key enforcement preventing parent deletion (`P2003`/`P2039`).
      9. NodeExecution default attempt to 1, unique `([executionId, nodeId])` enforcement (`P2002`), attempt incrementation (1 -> 2), and status transitions.
      10. ExecutionEvent sequence uniqueness (`P2002`), cross-execution sequence independence, and deterministic append order preservation (`orderBy: { sequence: 'asc' }`).
      11. ApprovalRequest `onDelete: SetNull` preserving approval records when reviewer and approver users are deleted.
      12. OutboxEvent unique non-null `idempotencyKey` (`P2002`), multiple null `idempotencyKey` records allowed, and status + `nextRetryAt` polling index query.
      13. Cascading deletion of `NodeExecution`, `ExecutionEvent`, and `ApprovalRequest` when parent `Execution` is deleted.
  - Decoupled Test Architecture:
    - Offline unit tests (`pnpm test` / `pnpm run test`) remain 100% database-independent (875 tests passing offline across 24 test files).
    - Live integration tests (`pnpm --filter @flowforge/database test:integration`) execute exclusively via explicit config against the disposable test database.
  - Continuous Integration:
    - Added `services.postgres` container (`postgres:17-alpine`) to `.github/workflows/ci.yml`.
    - Added migration deployment (`pnpm --filter @flowforge/database db:migrate:deploy`) and live integration tests (`pnpm --filter @flowforge/database test:integration`) against CI container using `FLOWFORGE_TEST_DATABASE_URL`.
- **Verification**: `[AGENT-LOCAL]`
  - 22 safety guard offline unit tests passing: `pnpm --filter @flowforge/database test`.
  - 19 database client offline unit tests passing: `pnpm --filter @flowforge/database test`.
  - 41 total offline tests in `@flowforge/database` passing.
  - Monorepo offline test baseline passing: 875 tests across 24 test files (`pnpm exec turbo run test --force`).
  - Full static checks passing: format (`pnpm run format:check`), root lint (`pnpm run lint:root`), workspace lint (`pnpm run lint`), workspace build (`pnpm run build`), workspace typecheck (`pnpm run typecheck`), and package test typechecks (`typecheck:test`).
- **Commit Status**: Preserved in working tree (developer-controlled commits).

---

### Milestone 2C-C1 — Tenant-Safe Repository Foundation and Workspace Access Enforcement

- **Date**: 2026-11-30
- **Status**: `COMPLETED`
- **Scope**: Build the tenant-safe persistence foundation in `@flowforge/database`: centralized workspace role-permission authorization policy, trusted actor identity boundary, read-only workspace repository, tenant-scoped workflow draft repository with structural contract validation (`Prisma.DbNull` for SQL NULL drafts), deterministic bounded cursor pagination, and sanitized domain error contracts.
- **Files Created**:
  - `packages/database/src/errors/repository-errors.ts`
  - `packages/database/src/access/workspace-access.ts`
  - `packages/database/src/repositories/pagination.ts`
  - `packages/database/src/repositories/workspace.repository.ts`
  - `packages/database/src/repositories/workflow-draft-validation.ts`
  - `packages/database/src/repositories/workflow.repository.ts`
  - `packages/database/test/workspace-access.spec.ts`
  - `packages/database/test/repository-utils.spec.ts`
  - `packages/database/test/integration/tenant-repositories.spec.ts`
- **Files Modified**:
  - `packages/database/package.json` (declared `@flowforge/contracts: workspace:*` dependency)
  - `packages/database/src/index.ts` (exported stable public repository APIs, access policy, pagination, and error contracts)
  - `pnpm-lock.yaml` (registered workspace link to `@flowforge/contracts`)
  - `README.md`
  - `DEVELOPMENT_PLAN.md`
  - `DEVELOPMENT_LOG.md`
  - `CHANGELOG.md`
- **Deliverables**:
  - Trusted Actor Identity Boundary: `TrustedActorContext` (`{ actorUserId }`) and `WorkspaceScopedActorContext` (`{ actorUserId, workspaceId }`). Documents explicitly that client-supplied user/workspace/workflow IDs are not proof of identity or membership until verified by an upstream auth layer; repository authorization checks actual `WorkspaceMember` rows in PostgreSQL.
  - Centralized Role Policy (`WORKSPACE_PERMISSION_MATRIX`): Enforces `OWNER`/`ADMIN`/`MEMBER` reads (`workspace:read`, `workflow:list`, `workflow:read`), restricts `workflow:draft:create` and `workflow:draft:update` to `OWNER`/`ADMIN`, and fails closed for unknown roles, unknown permissions, invalid IDs, and deferred permissions (`workspace:members:manage`, `workflow:publish`, `workflow:delete`).
  - Workspace Read Repository (`WorkspaceRepository`): Implements `listWorkspacesForUser`, `getAccessibleWorkspace`, and `getWorkspaceMembership`, filtering strictly by `members: { some: { userId: actorUserId } }` and returning identical `AccessDeniedError` / `null` responses for unknown and unauthorized workspaces.
  - Workflow Draft Repository (`WorkflowRepository`): Implements `listWorkflows`, `getWorkflowById`, `createWorkflowDraft`, `updateWorkflowMetadata`, and `updateWorkflowDraftGraph`. All reads filter by `workspaceId`; creations bind `workspaceId` and `createdById` from `actor`; mutations execute inside short transactions using workspace-scoped `updateManyAndReturn` predicates combined with active membership checks, never touching `WorkflowVersion`, `Execution`, or `OutboxEvent`.
  - Draft Graph Validation Boundary & SQL NULL Semantics: Uses `@flowforge/contracts` `WorkflowGraphSchema` via `validateWorkflowDraftGraph`, mapping cleared/null drafts via `Prisma.DbNull` to true SQL NULL (`"draftGraph" IS NULL`), preserving empty graphs `{ nodes: [], edges: [] }` and incomplete drafts as JSONB, while rejecting malformed structures before starting any transaction.
  - Bounded Deterministic Pagination (`normalizePaginationOptions`): Default limit `20`, max limit `100`, deterministic `createdAt ASC, id ASC` ordering, and explicit validation rejecting cross-tenant cursors.
  - Typed Error Hierarchy: `AccessDeniedError`, `ResourceNotFoundError`, `ValidationFailedError`, `ConflictError`, and `mapPrismaRepositoryError` (`P2002` -> `ConflictError`, `P2025` -> `ResourceNotFoundError`) concealing secrets while preserving real infrastructure errors.
- **Verification**: `[AGENT-LOCAL]`
  - Offline unit tests, static formatting, ESLint, TypeScript builds, and full monorepo offline test suite verified passing.
  - Live PostgreSQL 17 integration suite (`pnpm --filter @flowforge/database test:integration`) passed twice consecutively against disposable `flowforge_test` (31 tests across 2 files: 12 live schema tests + 19 tenant-repository tests) with zero residual fixture rows after teardown.
- **Known Limitations**:
  - Mutations run inside short transactions under Prisma default isolation (`READ COMMITTED`); instantaneous cross-session membership revocation across concurrent requests requires stricter locking/isolation in a later security-hardening milestone.

---

### Milestone 2C-C2 — Transactional Workflow Publishing and Immutable Workflow Versions

- **Date**: 2026-12-01
- **Status**: `COMPLETED`
- **Scope**: Implement transactional workflow publication, workspace publish authorization, Phase 2B readiness validation gating, parent-row pessimistic locking (`FOR UPDATE`), deterministic canonical snapshot normalization, duplicate-publish suppression (`reused_latest`), and tenant-safe published version reads.
- **Files Created**:
  - `packages/database/src/publishing/publication-errors.ts`
  - `packages/database/src/publishing/workflow-snapshot.ts`
  - `packages/database/src/publishing/workflow-publication.ts`
  - `packages/database/test/workflow-publication.spec.ts`
  - `packages/database/test/integration/workflow-publication.spec.ts`
- **Files Modified**:
  - `packages/database/package.json` (declared `@flowforge/workflow-core: workspace:*`)
  - `packages/database/src/access/workspace-access.ts` (activated `workflow:publish` for `OWNER` and `ADMIN`)
  - `packages/database/src/index.ts` (exported publication repository, snapshot helpers, and errors)
  - `packages/database/test/workspace-access.spec.ts`
  - `pnpm-lock.yaml`
  - `README.md`
  - `DEVELOPMENT_PLAN.md`
  - `DEVELOPMENT_LOG.md`
  - `CHANGELOG.md`
- **Deliverables**:
  - Authorization & Policy Activation: Enabled `workflow:publish` in `WORKSPACE_PERMISSION_MATRIX` exclusively for `OWNER` and `ADMIN`; kept `workflow:delete` and `workspace:members:manage` deferred (`[]`).
  - Locking & Draft Consistency (`WorkflowPublicationRepository.publishWorkflow`): Executes in a single interactive Prisma transaction (`READ COMMITTED`), verifies active `workflow:publish` membership, locks strictly the parent `Workflow` row via parameterized `$queryRaw` (`SELECT "id" FROM "Workflow" WHERE "id" = $1 AND "workspaceId" = $2 FOR UPDATE`), reloads `draftGraph` inside the locked transaction to eliminate TOCTOU races, rejects SQL NULL drafts (`WorkflowDraftMissingError`), runs `validateWorkflowPublishReadiness`, and allocates sequential `versionNumber` (`1, 2, 3, ...`) independently per workflow.
  - Validation Diagnostics: Rejects blocked graphs (`WorkflowPublishValidationError`) preserving sanitized stage-tagged `blockingIssues`; allows `checks_passed_with_advisories` preserving `advisories` and `topologicalNodeIds`.
  - Duplicate Publication & Snapshot Immutability: Normalizes object keys via `canonicalizeWorkflowGraphSnapshot` while preserving array ordering; suppresses identical consecutive publishes (`status: 'reused_latest'`) inside the lock while allowing re-publication of older definitions after a later version (`v1 -> v2 -> v3`).
  - Version Reads: Added tenant-scoped `listPublishedVersions` (`versionNumber DESC, id ASC`, bounded cursor pagination rejecting cross-tenant cursors), `getPublishedVersion`, and `getLatestPublishedVersion`.
- **Verification**: `[AGENT-LOCAL]`
  - Offline unit suite (`70` tests in `@flowforge/database`, `904` total across monorepo), static formatting, ESLint, TypeScript builds, and ESM runtime smoke test passing.
  - Live PostgreSQL 17 integration suite (`pnpm --filter @flowforge/database test:integration`) passed twice consecutively against disposable `flowforge_test` (`41` tests across 3 files: `12` live schema + `19` tenant repositories + `10` publication/concurrency tests) with zero residual fixture rows after teardown.
- **Known Limitations**:
  - `READ COMMITTED` transactions rely on upstream auth + short transaction lifetime; instantaneous cross-session role revocation during queued locks and SQL-level `WorkflowVersion` trigger protection remain deferred hardening items.

---

### Milestone 2C-C3A — Tenant-Safe Execution Persistence and Atomic Transactional Outbox Creation

- **Date**: 2026-12-01
- **Status**: `COMPLETED`
- **Scope**: Implement tenant-safe queued execution persistence (`ExecutionRepository`), workspace execution authorization, atomic transactional `EXECUTION_REQUESTED` outbox creation inside the same database transaction, workspace-namespaced idempotency with fingerprint mismatch detection and concurrent `P2002` recovery, strict JSON input bounds (`DbNull` vs `JsonNull`), and tenant-scoped execution read/list APIs while leaving outbox polling (`2C-C3B`) and worker execution (`Phase 3`) out of scope.
- **Files Created**:
  - `packages/database/src/outbox/outbox-event-types.ts`
  - `packages/database/src/outbox/transactional-outbox.ts`
  - `packages/database/src/execution/execution-types.ts`
  - `packages/database/src/execution/execution-validation.ts`
  - `packages/database/src/execution/execution.repository.ts`
  - `packages/database/test/execution-repository.spec.ts`
  - `packages/database/test/integration/execution-outbox.spec.ts`
- **Files Modified**:
  - `packages/database/src/access/workspace-access.ts` (activated `execution:read` for `OWNER`/`ADMIN`/`MEMBER` and `execution:start` for `OWNER`/`ADMIN`)
  - `packages/database/src/index.ts` (exported execution repository, outbox writer, validation helpers, and types)
  - `packages/database/test/workspace-access.spec.ts`
  - `README.md`
  - `DEVELOPMENT_PLAN.md`
  - `DEVELOPMENT_LOG.md`
  - `CHANGELOG.md`
- **Deliverables**:
  - Authorization & Policy Activation: Added `execution:read` (`OWNER`, `ADMIN`, `MEMBER`) and `execution:start` (`OWNER`, `ADMIN`) to `WORKSPACE_PERMISSION_MATRIX` while keeping non-members and deferred capabilities blocked fail-closed.
  - Transactional Outbox Writer (`outbox/outbox-event-types.ts`, `outbox/transactional-outbox.ts`): Atomically writes `OutboxEvent` (`aggregateType: 'Execution'`, `aggregateId: execution.id`, `eventType: 'EXECUTION_REQUESTED'`, `status: PENDING`, `retryCount: 0`, `nextRetryAt: execution.createdAt`) storing versioned payload metadata (`schemaVersion: 1`, `executionId`, `workspaceId`, `workflowId`, `workflowVersionId`, `triggerType`, `requestedByUserId`, `requestFingerprint`) without duplicating execution `input`.
  - Validation, JSON Input & Fingerprint Helpers (`execution/execution-validation.ts`): Restricts `triggerType` to `'MANUAL'`, requires non-empty `idempotencyKey` (`[A-Za-z0-9._:-]{1,128}`) before opening any database transaction, derives tenant-isolated SHA-256 `OutboxEvent.idempotencyKey` (`exec_req_v1:<hex>`) without falling back to random keys or null keys, preserves omitted (`Prisma.DbNull`) vs explicit `null` (`Prisma.JsonNull`) vs valid plain JSON objects/arrays bounded to max depth `32` and `262,144` UTF-8 bytes, and computes canonical SHA-256 request fingerprints across actor, workspace, workflow, version, trigger type, and input descriptor.
  - Execution Persistence & Reads (`execution/execution.repository.ts`): Inside one interactive transaction, `createExecutionRequest` validates `execution:start` membership and `WorkflowVersion -> Workflow -> Workspace` ownership, performs fast-path idempotent reuse checking, creates `Execution` (`status: PENDING`, `startedAt: null`, `completedAt: null`) alongside `OutboxEvent`, and recovers concurrent `P2002` idempotency conflicts (`classifyOutboxUniqueConflict`) fail-closed via one fresh independently authorized lookup verifying full outbox payload identity and matching `Execution` (`reused_existing` vs `ConflictError`), never relying on error message text alone and never replaying on unrelated constraints. Added tenant-scoped `getExecutionById` and filtered bounded cursor-paginated `listExecutions`.
- **Verification**: `[AGENT-LOCAL]`
  - Offline unit suite (`@flowforge/database` and full monorepo `turbo run test --force`), `pnpm install --frozen-lockfile`, ESLint, Prettier, TypeScript builds, and Node ESM runtime smoke test verified passing.
  - Live PostgreSQL 17 integration suite (`pnpm --filter @flowforge/database test:integration`) passed twice consecutively against disposable `flowforge_test` across all 4 integration suites (`live-schema.spec.ts`, `tenant-repositories.spec.ts`, `workflow-publication.spec.ts`, `execution-outbox.spec.ts`) with zero residual fixture rows after teardown.
- **Known Limitations**:
  - Request idempotency deduplication relies on retaining the `OutboxEvent` row (`idempotencyKey`), because the schema has no separate permanent idempotency ledger table; future outbox cleanup/archival must respect the deduplication retention window.
  - Exactly-once durable request persistence (`Execution` + `OutboxEvent`) does not imply exactly-once downstream worker execution; worker/outbox delivery remains at-least-once and still requires idempotent consumers.
  - Outbox polling/locking (`SELECT ... FOR UPDATE SKIP LOCKED`), Redis/BullMQ queue dispatch, worker execution state transitions, and webhook/cron triggers remain deferred to Milestone 2C-C3B and Phase 3.

---

### Milestone 2C-C3B — Reliable Transactional Outbox Claiming, Delivery State Persistence, Leases, Retries and Crash Recovery

- **Date**: 2026-12-01
- **Status**: `COMPLETED`
- **Scope**: Implement additive outbox lease schema/migration and PostgreSQL-backed `OutboxDeliveryRepository` supporting atomic `FOR UPDATE SKIP LOCKED` claiming, regenerating fencing tokens, database-clock lease expiration, stale-worker rejection, bounded exponential retry backoff, terminal exhaustion, expired-lease crash recovery, and C3A idempotency preservation without adding Redis/BullMQ/worker execution.
- **Files Created**:
  - `packages/database/prisma/migrations/20261201160707_add_outbox_lease_fields/migration.sql`
  - `packages/database/src/outbox/outbox-lease-types.ts`
  - `packages/database/src/outbox/outbox-retry-policy.ts`
  - `packages/database/src/outbox/outbox-claiming.ts`
  - `packages/database/src/outbox/outbox-delivery.ts`
  - `packages/database/test/outbox-delivery.spec.ts`
  - `packages/database/test/integration/outbox-delivery-lifecycle.spec.ts`
- **Files Modified**:
  - `packages/database/prisma/schema.prisma` (added nullable `leaseOwner`, `leaseToken`, `leaseExpiresAt` and `@@index([status, leaseExpiresAt])` on `OutboxEvent`)
  - `packages/database/src/index.ts` (exported `OutboxDeliveryRepository`, lease/retry policy helpers, error classes, and types)
  - `packages/database/vitest.integration.config.ts` (set `fileParallelism: false` to serialize integration test files sharing disposable `flowforge_test`)
  - `docs/adr/0004-at-least-once-processing-and-reliability.md`
  - `README.md`
  - `ARCHITECTURE.md`
  - `DEVELOPMENT_PLAN.md`
  - `DEVELOPMENT_LOG.md`
  - `CHANGELOG.md`
- **Deliverables**:
  - Additive Migration (`20261201160707_add_outbox_lease_fields`): Preserved `20261110151711_init`, all existing `OutboxEvent` rows, and `OutboxEvent_idempotencyKey_key`, adding `leaseOwner`, `leaseToken`, `leaseExpiresAt`, and `OutboxEvent_status_leaseExpiresAt_idx`.
  - Atomic Row-Level Claiming (`outbox-claiming.ts`): Uses parameterized PostgreSQL `FOR UPDATE SKIP LOCKED` to finalize expired exhausted `PROCESSING` rows to `FAILED`, then claim due `PENDING` rows plus recoverable expired `PROCESSING` rows (`retryCount + 1 < maxAttempts`) in deterministic `COALESCE(nextRetryAt, createdAt) ASC, createdAt ASC, id ASC` order, issuing per-row UUID fencing tokens (`gen_random_uuid()::text`), DB-clock `leaseExpiresAt`, and incrementing `retryCount` upon expired-lease crash recovery.
  - Stale-Worker Fencing & Acknowledgment (`outbox-delivery.ts`): Final SQL `UPDATE ... RETURNING` mutations require exact `id`, `status = 'PROCESSING'`, `leaseOwner`, `leaseToken`, and `leaseExpiresAt > NOW()`, raising sanitized `OutboxLeaseConflictError` (`ALREADY_TERMINAL`, `NOT_CLAIMED`, `LEASE_MISMATCH`, `LEASE_EXPIRED`) or `ResourceNotFoundError`. Acknowledgment sets `PROCESSED` without changing `retryCount`, `payload`, `Execution.status`, or `idempotencyKey`.
  - Overflow-Safe Retry Policy & Sanitization (`outbox-retry-policy.ts`, `outbox-lease-types.ts`): Computes bounded exponential backoff (`computeOutboxRetryDecision`), strips stack traces/credentials/URIs/SQL fragments from `lastError`, transitions exhaustion or non-retryable errors to `FAILED`, and protects worker trust boundaries.
- **Verification**: `[AGENT-LOCAL]`
  - Offline unit tests (`100` in `@flowforge/database`, `934` across monorepo), `pnpm install --frozen-lockfile`, ESLint, Prettier, TypeScript builds, and Node ESM smoke import verified passing.
  - Live PostgreSQL 17 integration suite (`pnpm --filter @flowforge/database test:integration`) passed twice consecutively against disposable `flowforge_test` across all 5 suites (`60` live tests total per run) with zero residual fixture rows after teardown.
- **Known Limitations**:
  - `SKIP LOCKED` prioritizes non-blocking concurrency across multiple relay workers over strict global FIFO ordering under high contention.
  - A relay crash after publishing externally but before committing `markOutboxDeliverySucceeded` leads to at-least-once duplicate delivery; downstream consumers must deduplicate using stable event identity.
  - Retaining `OutboxEvent` rows remains required while the C3A `idempotencyKey` deduplication window is active; archival/compaction, BullMQ/Redis publishing, and `NodeExecution`/`ExecutionEvent`/`ApprovalRequest` repositories remain deferred to `2C-C4A` / `2C-C4B` and `Phase 3`.

---

### Milestone 2C-C4A — Execution Lifecycle Persistence and Durable Execution Event History

- **Date**: 2026-12-02
- **Status**: `COMPLETED`
- **Scope**: Implement internal execution lifecycle persistence (`PENDING -> RUNNING -> COMPLETED | FAILED`) atomically paired with monotonically sequenced `ExecutionEvent` audit records and tenant-safe event history reads without modifying schema migrations or implementing DAG execution runtime, `NodeExecution` checkpoints, `ApprovalRequest` flows, or worker crash recovery.
- **Files Created**:
  - `packages/database/src/execution/execution-lifecycle-types.ts`
  - `packages/database/src/execution/execution-transition-policy.ts`
  - `packages/database/src/execution/execution-events.ts`
  - `packages/database/src/execution/execution-lifecycle.ts`
  - `packages/database/test/execution-lifecycle.spec.ts`
  - `packages/database/test/integration/execution-lifecycle-history.spec.ts`
- **Files Modified**:
  - `packages/database/src/execution/execution-validation.ts` (extracted shared `parseBoundedOptionalJsonValue` helper preserving C3A behavior)
  - `packages/database/src/index.ts` (exported `ExecutionLifecycleRepository`, `ExecutionEventRepository`, transition policy helpers, error classes, and types)
  - `README.md`
  - `ARCHITECTURE.md`
  - `DEVELOPMENT_PLAN.md`
  - `DEVELOPMENT_LOG.md`
  - `CHANGELOG.md`
- **Deliverables**:
  - Transition Policy (`execution-transition-policy.ts`): Enforces `PENDING -> RUNNING`, `RUNNING -> COMPLETED`, `RUNNING -> FAILED`, failing closed on direct `PENDING -> COMPLETED`, duplicate `startExecution`, terminal overwrites, and deferred states (`PAUSED`, `WAITING_FOR_APPROVAL`, `CANCELLED`) with `ExecutionTransitionConflictError`.
  - Atomic Lifecycle Repository (`execution-lifecycle.ts`): Locks parent `Execution` via `SELECT ... NOW() AS "dbNow" ... FOR UPDATE`, updates status/timestamps while keeping `workspaceId`, `workflowId`, `workflowVersionId`, `input`, and `OutboxEvent` intact, handles `output` (`DbNull` vs `JsonNull` vs validated JSON), sanitizes `error`, and appends `ExecutionEvent` (`EXECUTION_STARTED`, `EXECUTION_COMPLETED`, `EXECUTION_FAILED`) atomically.
  - Sequence & Tenant History (`execution-events.ts`): Allocates monotonic per-execution `sequence` (`COALESCE(MAX("sequence"), 0) + 1`) under the parent row lock protected by `@@unique([executionId, sequence])`, and provides tenant-scoped `listExecutionEvents` and `getExecutionEvent` enforcing `execution:read`, bounded `sequence ASC, id ASC` pagination, and cross-tenant/cross-execution rejection.
- **Verification**: `[AGENT-LOCAL]`
  - Offline unit tests (`110` in `@flowforge/database`, `944` across monorepo), `pnpm install --frozen-lockfile`, ESLint, Prettier, TypeScript builds, and Node ESM smoke import verified passing.
  - Live PostgreSQL 17 integration suite (`pnpm --filter @flowforge/database test:integration`) passed twice consecutively against disposable `flowforge_test` across all 6 suites (`67` live tests total per run) with zero residual fixture rows after teardown.
- **Known Limitations**:
  - Uses internal trusted worker identity (`TrustedExecutionRuntimeContext`) without distributed `RUNNING` execution lease fencing, heartbeats, or abandoned `RUNNING` execution crash recovery.
  - `NodeExecution` checkpoints, `ApprovalRequest` persistence, and workflow DAG execution runtime remain deferred to `2C-C4B` and `Phase 3`.

---

### Milestone 2C-C4B — Durable NodeExecution Checkpoints, Attempt Lifecycle and Concurrency-Safe Node History

- **Date**: 2026-12-02
- **Status**: `COMPLETED`
- **Scope**: Implement durable single-row `NodeExecution` checkpoints (`@@unique([executionId, nodeId])`), explicit attempt progression (`attempt >= 1`), `expectedAttempt` stale-attempt fencing, published `WorkflowVersion` node identity validation, atomic shared-sequence `ExecutionEvent` node attempt history (`NODE_ATTEMPT_STARTED`, `NODE_ATTEMPT_COMPLETED`, `NODE_ATTEMPT_FAILED`), and tenant-safe checkpoint reads without schema migrations, automatic retry scheduling, worker leases, or DAG execution.
- **Files Created**:
  - `packages/database/src/execution/node-execution-types.ts`
  - `packages/database/src/execution/node-transition-policy.ts`
  - `packages/database/src/execution/node-execution-validation.ts`
  - `packages/database/src/execution/node-execution.repository.ts`
  - `packages/database/test/node-execution.spec.ts`
  - `packages/database/test/integration/node-execution-checkpoints.spec.ts`
- **Files Modified**:
  - `packages/database/src/execution/execution-events.ts` (added `NODE_ATTEMPT_*` event builders and optional `nodeId` filter on `listExecutionEvents`)
  - `packages/database/src/index.ts` (exported `NodeExecutionRepository`, node transition policy helpers, error classes, validation helpers, and types)
  - `README.md`
  - `ARCHITECTURE.md`
  - `DEVELOPMENT_PLAN.md`
  - `DEVELOPMENT_LOG.md`
  - `CHANGELOG.md`
- **Deliverables**:
  - Node State Machine (`node-transition-policy.ts`): Supports `(none | PENDING) -> RUNNING` (`attempt = 1`), `RUNNING -> COMPLETED | FAILED` (same attempt), and explicit `FAILED -> RUNNING` (`attempt + 1`), rejecting `STALE_ATTEMPT`, `INVALID_ATTEMPT`, `ALREADY_RUNNING`, `ALREADY_COMPLETED`, `EXECUTION_NOT_RUNNING`, `MAX_ATTEMPTS_EXCEEDED`, and deferred `WAITING_FOR_APPROVAL` / `SKIPPED` / `CANCELLED` states cleanly.
  - Checkpoint & Sequence Consistency (`node-execution.repository.ts`): Acquires locks strictly in **Execution → NodeExecution → ExecutionEvent** order, verifies parent `Execution.status === RUNNING` and `nodeId` membership inside immutable `WorkflowVersion.definition`, validates bounded JSON `input`/`output` (`DbNull` vs `JsonNull`) and sanitized structured errors, clears prior attempt fields cleanly on retry/completion/failure, and reuses `appendExecutionEventTx`.
  - Tenant-Safe Reads (`getNodeExecutionCheckpoint`, `listNodeExecutionCheckpoints`): Enforces `execution:read`, bounded deterministic cursor pagination, and non-enumerating cross-tenant / cross-execution guards.
- **Verification**: `[AGENT-LOCAL]`
  - Offline unit tests (`118` in `@flowforge/database`, `952` across monorepo), `pnpm install --frozen-lockfile`, ESLint, Prettier, TypeScript builds, and NodeNext ESM smoke import verified passing.
  - Live PostgreSQL 17 integration suite (`pnpm --filter @flowforge/database test:integration`) passed twice consecutively against disposable `flowforge_test` across all 7 suites (`73` live tests total per run) with zero residual fixture rows after teardown.
- **Known Limitations**:
  - `NodeExecution` stores only the active checkpoint row; historical attempts rely on append-only `ExecutionEvent` records.
  - Attempt-number fencing protects against stale earlier attempts but does not provide distributed exclusive worker ownership leases, heartbeats, crash recovery of stuck `RUNNING` nodes, mid-step resumption, or automatic retry backoff scheduling.
  - `ApprovalRequest` lifecycle (`2C-C4C`) and DAG execution engine (`Phase 3`) remain deferred.

---

### Milestone 2C-C4C — Secure ApprovalRequest Persistence, Authorized Human Decisions, Atomic Audit History and Concurrency Safety

- **Date**: 2026-12-02
- **Status**: `COMPLETED`
- **Scope**: Implement attempt-bound `ApprovalRequest` creation, authorized human approve/reject decisions, terminal immutability, DB-clock expiration validation, sanitized decision payloads, atomic `ExecutionEvent` audit logging (`APPROVAL_REQUESTED`, `APPROVAL_APPROVED`, `APPROVAL_REJECTED`), and tenant-safe approval reads with a minimal additive attempt-identity migration and without implementing automatic `WAITING_FOR_APPROVAL` pause/resume, background expiry schedulers, or DAG execution.
- **Files Created**:
  - `packages/database/prisma/migrations/20261202154500_add_approval_request_attempt/migration.sql`
  - `packages/database/src/approval/approval-types.ts`
  - `packages/database/src/approval/approval-transition-policy.ts`
  - `packages/database/src/approval/approval-validation.ts`
  - `packages/database/src/approval/approval.repository.ts`
  - `packages/database/test/approval-request.spec.ts`
  - `packages/database/test/integration/approval-request-lifecycle.spec.ts`
- **Files Modified**:
  - `packages/database/prisma/schema.prisma` (added `nodeAttempt Int @default(1)` and `@@unique([nodeExecutionId, nodeAttempt])` on `ApprovalRequest`)
  - `packages/database/src/access/workspace-access.ts` (added `approval:read` and `approval:decide` permissions)
  - `packages/database/src/execution/execution-events.ts` (added `APPROVAL_REQUESTED`, `APPROVAL_APPROVED`, `APPROVAL_REJECTED` and `buildApprovalEventPayload`)
  - `packages/database/src/index.ts` (exported `ApprovalRepository`, transition policy helpers, conflict error, validation helpers, constants, and types)
  - `packages/database/test/workspace-access.spec.ts` (added `approval:read` and `approval:decide` role matrix checks)
  - `README.md`, `ARCHITECTURE.md`, `DEVELOPMENT_PLAN.md`, `DEVELOPMENT_LOG.md`, `CHANGELOG.md`
- **Deliverables**:
  - Additive Migration (`20261202154500_add_approval_request_attempt`): Binds each `ApprovalRequest` row to `(nodeExecutionId, nodeAttempt)` in PostgreSQL so stale historical approvals cannot silently authorize retry attempts.
  - Creation & Decision Boundaries (`approval.repository.ts`): Acquires row locks strictly in **Execution → NodeExecution → ApprovalRequest → ExecutionEvent** order (`FOR UPDATE`); validates `Execution.status === RUNNING`, `NodeExecution.status === RUNNING` at `expectedAttempt`, and published `WorkflowVersion.definition` `APPROVAL` gate config (`ApprovalNodeConfigSchema`). Human decisions fail closed unless the actor holds active workspace membership with `approval:decide` (`OWNER`/`ADMIN`), satisfies gate `policy.roles`, matches `assignedToUserId` when assigned, and resolves a non-expired `PENDING` request matching the active `NodeExecution.attempt`.
  - Audit & Reads (`execution-events.ts`, `approval.repository.ts`): Emits shared-sequence `ExecutionEvent` audit entries atomically with mutations and provides tenant-safe `getApprovalRequest`, `listApprovalRequests`, and `listExecutionApprovals` excluding `actionPayload` from list summaries.
- **Verification**: `[AGENT-LOCAL]`
  - Offline unit tests (`126` in `@flowforge/database`, `960` across monorepo), Prettier, ESLint, Prisma validate/generate, TypeScript builds, and NodeNext ESM smoke import verified passing.
  - Live PostgreSQL 17 integration suite (`pnpm --filter @flowforge/database test:integration`) passed twice consecutively against disposable `flowforge_test` across all 8 suites (`80` live tests per run) with zero residual fixture rows after teardown.
- **Known Limitations**:
  - `ApprovalRequest` creation is worker-initiated (`TrustedExecutionRuntimeContext`) with no `requestedByUserId` column, so requester-vs-approver separation is not represented on `ApprovalRequest`.
  - Expiration is enforced at decision time (`expiresAt <= NOW()`); automatic background expiration (`ApprovalStatus.EXPIRED` transitions) and automatic workflow suspension/resumption (`WAITING_FOR_APPROVAL`, `CANCELLED`, BullMQ dispatch, DAG execution) remain deferred to Phase 3.

---

### Milestone 3A — First Deterministic Workflow Execution Runtime (`INPUT -> TRANSFORM -> OUTPUT`)

- **Date**: 2026-12-02
- **Status**: `COMPLETED`
- **Scope**: Build the first minimal, real, deterministic workflow execution runtime slice under `apps/worker/src/runtime/` (`@flowforge/worker/runtime`) plus a guarded local CLI demo (`apps/worker/src/demo/`) executing published `INPUT -> TRANSFORM -> OUTPUT` workflows against live PostgreSQL via C4A/C4B repositories without implementing BullMQ/Redis dispatch, parallel DAG scheduling, conditional branching, retries, LLM/tool execution, or HTTP APIs.
- **Files Created**:
  - `apps/worker/src/runtime/runtime-errors.ts`
  - `apps/worker/src/runtime/runtime-types.ts`
  - `apps/worker/src/runtime/linear-graph-planner.ts`
  - `apps/worker/src/runtime/value-resolver.ts`
  - `apps/worker/src/runtime/node-executors.ts`
  - `apps/worker/src/runtime/deterministic-workflow-runner.ts`
  - `apps/worker/src/runtime/index.ts`
  - `apps/worker/src/demo/demo-safety.ts`
  - `apps/worker/src/demo/run-demo.ts`
  - `apps/worker/src/demo/cleanup-demo.ts`
  - `apps/worker/vitest.config.ts`
  - `apps/worker/vitest.integration.config.ts`
  - `apps/worker/test/runtime-workflow.spec.ts`
  - `apps/worker/test/demo-safety.spec.ts`
  - `apps/worker/test/integration/execution-runtime.spec.ts`
- **Files Modified**:
  - `apps/worker/package.json` (linked `@flowforge/contracts`, `@flowforge/database`, `@flowforge/workflow-core`, exported `./runtime`, added `demo`, `demo:cleanup`, `test:integration`, and `typecheck:test` inside `test`)
  - `pnpm-lock.yaml` (updated workspace dependency lockfile)
  - `.github/workflows/ci.yml` (added `pnpm --filter @flowforge/worker test:integration` after migrations)
  - `README.md`, `ARCHITECTURE.md`, `DEVELOPMENT_PLAN.md`, `DEVELOPMENT_LOG.md`, `CHANGELOG.md`
- **Deliverables**:
  - Graph Planning & Integrity (`linear-graph-planner.ts`): Reuses `WorkflowGraphSchema`, `ConfiguredWorkflowNodeSchema`, and `@flowforge/workflow-core` `validateWorkflowPublishReadiness` + `topologicalNodeIds`, rejecting non-linear, extra-node, branching, and unsupported-node definitions cleanly during preflight before transitioning `Execution` `PENDING -> RUNNING`.
  - Deterministic Executors & Data Propagation (`node-executors.ts`, `value-resolver.ts`): Implements `InputNodeExecutor` (rejecting `null` or non-object inputs when `fields.length > 0`), declarative `TransformNodeExecutor` (`json_pick`, `json_set`, `template_string`, `math_op`), `OutputNodeExecutor`, and `NodeExecutorRegistry` using safe own-property path traversal, bounded JSON validation, execution-local value maps, and zero `eval` or arbitrary JS execution.
  - Runner & Atomic Persistence (`deterministic-workflow-runner.ts`): Runs preflight before admission, enforces C4A atomic `PENDING -> RUNNING` duplicate admission control, reads pinned `WorkflowVersion.definition` (never `draftGraph`), persists short-transaction C4B `NodeExecution` checkpoints outside pure compute, finalizes `Execution.status = COMPLETED` with real computed output, and surfaces failure/secondary-persistence errors cleanly.
  - Guarded Local Demo (`demo-safety.ts`, `run-demo.ts`, `cleanup-demo.ts`): Exposes `pnpm --filter @flowforge/worker demo` and ID-scoped `demo:cleanup` strictly reading `FLOWFORGE_DEMO_DATABASE_URL` targeting `flowforge_dev` on loopback port `5432` (never `DATABASE_URL` or `flowforge_test`), verifying SQL identity prior to running real repositories and `DeterministicWorkflowRunner`. The demo invokes the runner directly after creating `Execution` + `OutboxEvent` and intentionally leaves `OutboxEvent.status = PENDING` (bypassing async outbox delivery, since no broker/relay runs in Phase 3A).
- **Verification**: `[AGENT-LOCAL]`
  - Offline unit tests (`14` in `@flowforge/worker`, `973` across monorepo), Prettier, ESLint, Prisma validate/generate, full Turbo builds, and NodeNext ESM smoke imports verified passing.
  - Guarded demo command (`pnpm --filter @flowforge/worker demo`) and scoped cleanup (`demo:cleanup`) executed cleanly against PostgreSQL 17 `flowforge_dev`.
  - Live PostgreSQL 17 integration suites passed twice consecutively across both `@flowforge/database` (`80` live tests per run) and `@flowforge/worker` (`4` live E2E/differential/failure/concurrency tests per run; `84` live tests total) with zero residual fixture rows after teardown.
- **Known Limitations**:
  - Supports strictly linear `INPUT -> TRANSFORM -> OUTPUT` workflows only; outbox delivery relay, BullMQ/Redis dispatch, branching, joins, parallel scheduling, automatic retries, external side-effect execution, and durable `RUNNING` execution leases/crash recovery remain deferred to Phase 3B+.

---

### Milestone 3B-A — Authentication, Session Management and Trusted Actor Identity

- **Date**: 2026-12-11
- **Status**: `COMPLETED`
- **Scope**: Implement production-minded credential authentication (`POST /api/v1/auth/register`, `/login`, `/refresh`, `/logout`, `GET /api/v1/auth/me`), additive `User.passwordHash` + `AuthSession` persistence, `AuthRepository`, short-lived HS256 JWT access tokens, HttpOnly opaque refresh cookie rotation with family reuse revocation, `JwtAuthGuard` + `@CurrentActor()`, `OriginValidationGuard`, non-wildcard credentialed CORS, and process-local throttling in `apps/api`.
- **Files Created**:
  - `packages/contracts/src/auth/auth-contracts.ts`
  - `packages/contracts/test/auth-contracts.spec.ts`
  - `packages/database/prisma/migrations/20261211064029_add_user_password_and_auth_sessions/migration.sql`
  - `packages/database/src/auth/auth-types.ts`
  - `packages/database/src/auth/auth.repository.ts`
  - `packages/database/test/auth-repository.spec.ts`
  - `apps/api/.env.example`
  - `apps/api/src/config/api-config.ts`
  - `apps/api/src/config/api-config.module.ts`
  - `apps/api/src/common/filters/http-exception.filter.ts`
  - `apps/api/src/common/pipes/zod-validation.pipe.ts`
  - `apps/api/src/database/prisma.service.ts`
  - `apps/api/src/database/database.module.ts`
  - `apps/api/src/auth/auth.constants.ts`
  - `apps/api/src/auth/auth-cookie.utils.ts`
  - `apps/api/src/auth/password-hasher.service.ts`
  - `apps/api/src/auth/auth-token.service.ts`
  - `apps/api/src/auth/guards/origin-validation.guard.ts`
  - `apps/api/src/auth/guards/jwt-auth.guard.ts`
  - `apps/api/src/auth/decorators/current-actor.decorator.ts`
  - `apps/api/src/auth/auth.service.ts`
  - `apps/api/src/auth/auth.controller.ts`
  - `apps/api/src/auth/auth.module.ts`
  - `apps/api/src/app.bootstrap.ts`
  - `apps/api/vitest.integration.config.ts`
  - `apps/api/test/auth-unit.spec.ts`
  - `apps/api/test/integration/auth-api.spec.ts`
- **Files Modified**:
  - `packages/contracts/src/index.ts`
  - `packages/database/prisma/schema.prisma`
  - `packages/database/src/client.ts`
  - `packages/database/src/index.ts`
  - `packages/database/test/client.spec.ts`
  - `apps/api/package.json`
  - `apps/api/vitest.config.ts`
  - `apps/api/src/app.module.ts`
  - `apps/api/src/main.ts`
  - `apps/api/test/health.e2e-spec.ts`
  - `pnpm-lock.yaml`
  - `.github/workflows/ci.yml`
  - `README.md`, `ARCHITECTURE.md`, `DEVELOPMENT_PLAN.md`, `DEVELOPMENT_LOG.md`, `CHANGELOG.md`
- **Verification**: `[AGENT-LOCAL]`
  - Verified offline unit/type/lint/format/build suites across monorepo (`988` offline tests across `37` files) and live PostgreSQL 17 integration suites twice consecutively (`@flowforge/database` `80` tests, `@flowforge/worker` `4` tests, `@flowforge/api` `4` tests; `88` live tests across `10` files) with zero residual fixtures and startup fail-closed verification.
- **Known Limitations**:
  - Access JWTs remain stateless until short expiration after logout; rate limiting (`@nestjs/throttler`) is process-local in memory (not distributed across instances); password reset, email verification, OAuth/SSO, MFA, and workspace/workflow endpoints remain deferred to Phase 3B-B+.

### Milestone 3B-B — Functional Backend APIs (Workspaces, Workflows, Publishing, Execution Initiation & History)

- **Date**: 2026-12-13
- **Status**: `COMPLETED`
- **Scope**: Expose authenticated, workspace-scoped REST APIs in `apps/api` under `/api/v1` backed strictly by `@flowforge/contracts` Zod schemas and `@flowforge/database` tenant-safe repositories for workspace creation/discovery, workflow draft CRUD, validation-backed immutable publishing, and mandatory `Idempotency-Key` asynchronous execution creation (`HTTP 202` leaving `PENDING` `Execution` + atomic `OutboxEvent`) and event history retrieval.
- **Files Created**:
  - `packages/contracts/src/common/string-guards.ts`
  - `packages/contracts/src/api/api-pagination-contracts.ts`
  - `packages/contracts/src/workspace/workspace-contracts.ts`
  - `packages/contracts/src/workflow/workflow-api-contracts.ts`
  - `packages/contracts/src/execution/execution-contracts.ts`
  - `packages/contracts/test/api-contracts.spec.ts`
  - `apps/api/src/common/serializers/domain-serializers.ts`
  - `apps/api/src/workspaces/workspaces.service.ts`
  - `apps/api/src/workspaces/workspaces.controller.ts`
  - `apps/api/src/workspaces/workspaces.module.ts`
  - `apps/api/src/workflows/workflows.service.ts`
  - `apps/api/src/workflows/workflows.controller.ts`
  - `apps/api/src/workflows/workflows.module.ts`
  - `apps/api/src/executions/executions.service.ts`
  - `apps/api/src/executions/executions.controller.ts`
  - `apps/api/src/executions/executions.module.ts`
  - `apps/api/test/tenant-api-unit.spec.ts`
  - `apps/api/test/integration/tenant-api.spec.ts`
- **Files Modified**:
  - `packages/contracts/src/auth/auth-contracts.ts`
  - `packages/contracts/src/index.ts`
  - `packages/database/src/repositories/workspace.repository.ts`
  - `packages/database/src/repositories/workflow.repository.ts`
  - `packages/database/src/index.ts`
  - `packages/database/test/repository-utils.spec.ts`
  - `apps/api/src/app.bootstrap.ts`
  - `apps/api/src/app.module.ts`
  - `apps/api/src/common/filters/http-exception.filter.ts`
  - `apps/api/src/common/pipes/zod-validation.pipe.ts`
  - `apps/api/src/database/database.module.ts`
  - `.github/workflows/ci.yml`
  - `README.md`, `ARCHITECTURE.md`, `DEVELOPMENT_PLAN.md`, `DEVELOPMENT_LOG.md`, `CHANGELOG.md`
- **Verification**: `[AGENT-LOCAL]`
  - Offline quality gates (`format:check`, `lint:root`, `lint`, `typecheck`, `build`, `test --concurrency=1`) passed across monorepo (`1000` offline tests across `39` files).
  - Live PostgreSQL 17 integration suites passed across two consecutive full runs without resets (`@flowforge/database` `8` files / `80` tests, `@flowforge/worker` `1` file / `4` tests, `@flowforge/api` `2` files / `8` tests; `92` tests across `11` files per run), followed by two additional consecutive `@flowforge/api` live runs (`2` files / `8` tests each) verifying the final `tenant-api.spec.ts` assertions and Phase 3A demo verification on `flowforge_dev` with zero residual rows in `flowforge_test`.
- **Known Limitations**:
  - `POST .../executions` persists `Execution (PENDING)` and `OutboxEvent (PENDING)` without synchronous worker dispatch or Redis/BullMQ queue relay.
  - `execution:start` enforces `WORKSPACE_PERMISSION_MATRIX` allowing `OWNER` and `ADMIN` while denying `MEMBER` (`HTTP 403`).
  - Workspace invitations/member management, SSE event streaming, and approval HTTP endpoints remain deferred.

### Milestone 3C — Functional Frontend Console, Auth Sessions & Modular Workflow Editor

- **Date**: 2026-12-13
- **Status**: `COMPLETED` (Live Browser E2E Skipped — Chrome DevTools Blocked)
- **Scope**: Transform `apps/web` (`@flowforge/web`) from its Phase 1 static landing page into a functional authenticated Next.js 16 + React 19 workflow orchestration console integrated with `@flowforge/api` (`/api/v1`), `@flowforge/contracts`, and `@flowforge/workflow-core`.
- **Files Created**:
  - `apps/web/.env.example`
  - `apps/web/tsconfig.test.json`
  - `apps/web/vitest.config.ts`
  - `apps/web/src/lib/config.ts`
  - `apps/web/src/lib/errors.ts`
  - `apps/web/src/lib/api-client.ts`
  - `apps/web/src/lib/auth-context.tsx`
  - `apps/web/src/lib/workspace-context.tsx`
  - `apps/web/src/lib/formatters.ts`
  - `apps/web/src/components/ui.tsx`
  - `apps/web/src/components/AppShell.tsx`
  - `apps/web/src/components/WorkspaceCreatorForm.tsx`
  - `apps/web/src/components/ExecutionLaunchCard.tsx`
  - `apps/web/src/components/editor/graph-operations.ts`
  - `apps/web/src/components/editor/ValueBindingEditor.tsx`
  - `apps/web/src/components/editor/NodeConfigInspector.tsx`
  - `apps/web/src/components/editor/WorkflowCanvas.tsx`
  - `apps/web/src/components/editor/WorkflowEditor.tsx`
  - `apps/web/src/app/login/page.tsx`
  - `apps/web/src/app/register/page.tsx`
  - `apps/web/src/app/app/layout.tsx`
  - `apps/web/src/app/app/page.tsx`
  - `apps/web/src/app/app/workspaces/page.tsx`
  - `apps/web/src/app/app/workflows/page.tsx`
  - `apps/web/src/app/app/workflows/[workflowId]/page.tsx`
  - `apps/web/src/app/app/workflows/[workflowId]/versions/[versionId]/page.tsx`
  - `apps/web/src/app/app/executions/page.tsx`
  - `apps/web/src/app/app/executions/[executionId]/page.tsx`
  - `apps/web/test/setup.ts`
  - `apps/web/test/api-client-and-auth.spec.tsx`
  - `apps/web/test/workspaces-and-overview.spec.tsx`
  - `apps/web/test/workflow-editor.spec.tsx`
  - `apps/web/test/workflows-and-executions.spec.tsx`
- **Files Modified**:
  - `apps/web/package.json`
  - `apps/web/next.config.ts`
  - `apps/web/tsconfig.json`
  - `apps/web/src/app/globals.css`
  - `apps/web/src/app/layout.tsx`
  - `apps/web/src/app/page.tsx`
  - `pnpm-lock.yaml`
  - `.github/workflows/ci.yml`
  - `README.md`, `ARCHITECTURE.md`, `DEVELOPMENT_PLAN.md`, `DEVELOPMENT_LOG.md`, `CHANGELOG.md`
- **Verification**: `[AGENT-LOCAL]`
  - Offline workspace quality gates (`format:check`, `lint:root`, `lint`, `typecheck`, `@flowforge/web typecheck:test`, `turbo run build --force`, and `turbo run test --force --concurrency=1`) verified across all packages (`43` files / `1013` offline tests including `4` files / `13` Vitest + React Testing Library tests in `@flowforge/web`).
  - A browser check was blocked by the local debugging configuration. No browser pass was recorded for that attempt.
- **Known Limitations**:
  - Interactive visual editor authoring covers `INPUT`, declarative `TRANSFORM` (`json_pick`, `json_set`, `template_string`, `math_op`), and `OUTPUT` nodes (other node kinds are preserved read-only on canvas).
  - Execution requests submit mandatory `Idempotency-Key` headers, handle `HTTP 202`, and honestly render `PENDING` awaiting-outbox-dispatch notices without simulated execution progress until async BullMQ/Redis outbox dispatch is added.
  - Full React Flow (`@xyflow/react`) 7-node canvas, SSE live streaming, approval decision UI, workspace invitations, and live Chrome E2E verification remain unverified in Chrome / deferred to Phase 3D+ and Phase 4.

### Milestone 3D-A — Reliable Asynchronous Execution Engine (Outbox Relay, BullMQ/Redis, Lease Recovery & UI Polling)

- **Date**: 2026-12-19
- **Status**: `COMPLETED` (Live API + Worker Cross-Process E2E Verified; Interactive Chrome UI Skipped)
- **Scope**: Implement the asynchronous execution pipeline connecting PostgreSQL transactional outbox rows (`OutboxEvent`), Redis `7.4` / BullMQ, `apps/worker` (`ExecutionOutboxRelay`, `ExecutionQueueWorker`, `FlowForgeWorkerService`, checkpoint-aware lease recovery), `apps/api` (`GET .../executions/:executionId/nodes`), and `apps/web` bounded execution polling + `Node Checkpoints` view without altering `POST .../executions`'s outbox-only atomicity.
- **Files Created**:
  - `apps/worker/.env.example`
  - `apps/worker/src/config/worker-config.ts`
  - `apps/worker/src/queue/execution-queue-contracts.ts`
  - `apps/worker/src/queue/redis-test-safety.ts`
  - `apps/worker/src/relay/outbox-relay.ts`
  - `apps/worker/src/consumer/execution-job-processor.ts`
  - `apps/worker/src/worker-service.ts`
  - `apps/worker/test/async-execution-pipeline.spec.ts`
  - `apps/worker/test/integration/async-outbox-bullmq.spec.ts`
  - `packages/database/prisma/migrations/20261219000000_add_execution_lease_fields/migration.sql`
- **Files Modified**:
  - `docker-compose.yml` (`redis:7.4-alpine`, `127.0.0.1:6379`, `--appendonly yes --maxmemory-policy noeviction`), `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `.github/workflows/ci.yml`
  - `packages/contracts/src/execution/execution-contracts.ts`, `packages/contracts/src/index.ts`, `packages/contracts/test/api-contracts.spec.ts`
  - `packages/database/prisma/schema.prisma`, `packages/database/src/index.ts`, `packages/database/src/outbox/*`, `packages/database/src/execution/*`
  - `packages/database/test/outbox-delivery.spec.ts`, `execution-lifecycle.spec.ts`, `test/integration/outbox-delivery-lifecycle.spec.ts`, `test/integration/execution-lifecycle-history.spec.ts`
  - `apps/api/src/database/database.module.ts`, `src/common/serializers/domain-serializers.ts`, `src/executions/*`, `test/tenant-api-unit.spec.ts`, `test/integration/tenant-api.spec.ts`
  - `apps/worker/package.json`, `src/main.ts`, `src/runtime/runtime-types.ts`, `src/runtime/deterministic-workflow-runner.ts`, `src/runtime/index.ts`, `test/worker-process.spec.ts`
  - `apps/web/src/lib/api-client.ts`, `src/app/app/executions/page.tsx`, `src/app/app/executions/[executionId]/page.tsx`, `test/workflows-and-executions.spec.tsx`
  - `README.md`, `ARCHITECTURE.md`, `TECHNICAL_DECISIONS.md`, `DEVELOPMENT_PLAN.md`, `DEVELOPMENT_LOG.md`, `CHANGELOG.md`
- **Verification**: `[AGENT-LOCAL]`
  - Offline checks passed across 44 files / 1,027 tests (`@flowforge/contracts` 14 files / 449 tests; `@flowforge/workflow-core` 7 files / 389 tests; `@flowforge/database` 11 files / 134 tests; `@flowforge/api` 4 files / 16 tests; `@flowforge/worker` 4 files / 24 tests; `@flowforge/web` 4 files / 15 tests).
  - Live integration suites verified across two consecutive runs against PostgreSQL `17` (`flowforge_test`) and Redis `7.4` (`redis://127.0.0.1:6379/1`, isolated from dev DB `/0`): `@flowforge/database` 8 files / 82 tests, `@flowforge/worker` 2 files / 7 tests, `@flowforge/api` 2 files / 8 tests (97 distinct live tests total).
  - Live compiled multi-process verification (`node apps/api/dist/main.js` + `node apps/worker/dist/main.js`) passed end-to-end against `flowforge_test` + Redis `/1` (`register -> workspace -> workflow -> publish -> POST .../executions (202 PENDING) -> OutboxRelay -> BullMQ -> Worker -> COMPLETED + 3 NodeExecutions + 8 ExecutionEvents + Outbox PROCESSED`).
- **Known Limitations**:
  - Execution runtime executes linear `INPUT -> TRANSFORM -> OUTPUT` workflows; `CONDITION` branching, parallel/join DAG scheduling, per-node retry policies, `LLM`, `MCP_TOOL`, and `WAITING_FOR_APPROVAL` pause/resume remain deferred to Phase 3D-B+ / Phase 4.
  - UI live updates use bounded backoff polling against `/executions/:id`, `/nodes`, and `/events` rather than Redis Pub/Sub SSE streaming; interactive Chrome E2E browser testing remains unverified due to absent Chrome `DevToolsActivePort`.

### Milestone 3D-A Reliability Hardening — Execution Lease Fencing, Heartbeat Renewal & Polling Coordination

- **Date**: 2026-12-19
- **Status**: `COMPLETED` (All Offline, Double Live PostgreSQL/Redis & Cross-Process E2E Suites Passed; Interactive Chrome UI Skipped)
- **Scope**: Remediate the stale-worker execution lease-fencing gap and related reliability findings from the Phase 3D-A Final Reliability and Security Audit without redesigning the queue architecture or starting Phase 3D-B.
- **Files Created**:
  - `apps/worker/src/runtime/execution-lease-heartbeat.ts` (`ExecutionLeaseHeartbeat`, `resolveExecutionHeartbeatIntervalMs`, `MIN_EXECUTION_HEARTBEAT_INTERVAL_MS`, `DEFAULT_MAX_HEARTBEAT_TRANSIENT_FAILURES`)
- **Files Modified**:
  - `packages/database/src/execution/execution-lifecycle-types.ts`, `execution-lifecycle.ts` (mandatory `expectedLeaseToken` on `completeExecution`/`failExecution`, default lease acquisition in `startExecution`, DB-clock `isLeaseActive` check under `FOR UPDATE`)
  - `packages/database/src/execution/node-execution-types.ts`, `node-transition-policy.ts`, `node-execution.repository.ts` (required `expectedExecutionLeaseToken` across all 4 node mutations, `'LEASE_CONFLICT'` reason, `lockAndVerifyNodeContext` enforcing `leaseOwner`, `leaseToken`, and PostgreSQL `NOW()` expiry before node writes and all 5 in-transaction `appendExecutionEventTx` calls)
  - `apps/worker/src/runtime/runtime-errors.ts`, `runtime-types.ts`, `deterministic-workflow-runner.ts`, `index.ts`, `src/consumer/execution-job-processor.ts`, `src/config/worker-config.ts`, `src/worker-service.ts`, `.env.example` (continuous non-overlapping lease renewal via `EXECUTION_HEARTBEAT_INTERVAL_MS` < `EXECUTION_LEASE_DURATION_MS`, abort propagation, `EXECUTION_LEASE_LOST` -> BullMQ `UnrecoverableError`, suppression of stale `persistExecutionFailure` writes)
  - `apps/web/src/app/app/executions/[executionId]/page.tsx` (single-flight coordinated fetching across auto-poll/manual refresh/filters/pagination, monotonic request sequencing, and expanded event pagination preservation)
  - Tests: `packages/database/test/{execution-lifecycle,node-execution}.spec.ts`, `packages/database/test/integration/{approval-request-lifecycle,execution-lifecycle-history,node-execution-checkpoints}.spec.ts`, `apps/worker/test/{runtime-workflow,async-execution-pipeline}.spec.ts`, `apps/worker/test/integration/async-outbox-bullmq.spec.ts`, `apps/api/test/integration/tenant-api.spec.ts` (`/nodes` `401`, `limit=101` -> `400`, no-lease/no-payload leak checks), `apps/web/test/workflows-and-executions.spec.tsx`
  - Docs: `ARCHITECTURE.md`, `README.md`, `DEVELOPMENT_LOG.md`, `CHANGELOG.md`
- **Verification**: `[AGENT-LOCAL]`
  - `format:check`, `lint:root`, `lint`, `typecheck`, `db:validate`, `typecheck:test` (all 6 packages), `turbo run build --force --concurrency=1`, and `turbo run test --force --concurrency=1` passed (`44` files / `1,030` offline tests).
  - Double consecutive live integration runs passed against `flowforge_test` + Redis DB `/1`: `@flowforge/database` `8` files / `83` tests, `@flowforge/worker` `2` files / `8` tests, `@flowforge/api` `2` files / `8` tests (`99` distinct live tests).
  - Compiled cross-process API + Worker E2E passed (`PENDING -> COMPLETED`, `output: { score: 45, summary: "flowforge/async:9" }`, `checkpointCount: 3`, `eventCount: 8`, `outboxStatus: PROCESSED`).
- **Known Limitations**:
  - Same deferred Phase 3D-B+ / Phase 4 capabilities (`CONDITION` branching, non-linear DAGs, node retries, LLM/MCP nodes, `PAUSED`/`WAITING_FOR_APPROVAL`, SSE streaming) and absent Chrome `DevToolsActivePort` for interactive browser verification.

### Milestone 3D-B — First Real LLM Node (Gemini Integration & Durable Invocation Ledger)

- **Date**: 2026-12-20
- **Status**: `COMPLETED` (Offline, Double Live PostgreSQL/Redis, Deterministic E2E & Real Gemini 3.8 Flash Cross-Process E2E Passed)
- **Scope**: Enable `INPUT -> LLM -> OUTPUT` and `INPUT -> TRANSFORM -> LLM -> OUTPUT` using Google's official `@google/genai@3.11.1` Interactions API adapter (`store: false`, `stream: false`, `automatic_continuation: false`, `retries: { strategy: 'none' }`, `maxRetries: 0`) through the existing API -> PostgreSQL Outbox -> Relay -> BullMQ -> Worker -> PostgreSQL -> Frontend pipeline, with a lease-fenced `LlmInvocation` ledger preventing duplicate billable calls during crash recovery or ambiguous timeouts.
- **Files Created**:
  - `packages/database/prisma/migrations/20261219120000_add_llm_invocation_ledger/migration.sql`
  - `packages/database/src/llm/llm-invocation-types.ts`, `llm-invocation.repository.ts`
  - `apps/worker/src/llm/llm-provider-types.ts`, `gemini-provider.ts`, `index.ts`
  - `apps/worker/scripts/verify-live-llm-e2e.mjs` (opt-in `FLOWFORGE_LIVE_LLM=1`, fail-closed)
  - `apps/worker/test/gemini-provider.spec.ts`, `llm-runtime.spec.ts`, `test/integration/llm-invocation-recovery.spec.ts`
  - `apps/web/test/llm-workflow-ui.spec.tsx`
- **Files Modified**:
  - `pnpm-workspace.yaml` (`protobufjs: false`), `pnpm-lock.yaml`, `apps/worker/package.json` (`@google/genai: 3.11.1`, `test:live-llm`), `apps/worker/.env.example`
  - `packages/contracts/src/workflow/node-configs/llm-config.ts`, `src/index.ts`, contract & workflow-core tests updated for strict Gemini-only contract
  - `packages/database/prisma/schema.prisma`, `src/client.ts`, `src/execution/execution-events.ts`, `src/index.ts`
  - `apps/worker/src/config/worker-config.ts`, `src/consumer/execution-job-processor.ts`, `src/worker-service.ts`, `src/runtime/{runtime-errors,runtime-types,linear-graph-planner,deterministic-workflow-runner,index}.ts`, worker tests
  - `apps/web/src/components/editor/{graph-operations,WorkflowCanvas,WorkflowEditor,NodeConfigInspector}.tsx`/`.ts`, `src/lib/formatters.ts`, `src/app/app/workflows/page.tsx`, `src/app/app/executions/[executionId]/page.tsx`, `test/workflow-editor.spec.tsx`
  - Docs: `README.md`, `ARCHITECTURE.md`, `TECHNICAL_DECISIONS.md`, `DEVELOPMENT_PLAN.md`, `DEVELOPMENT_LOG.md`, `CHANGELOG.md`
- **Verification**: `[AGENT-LOCAL]`
  - Offline checks passed across `47` files / `1,000` tests (`@flowforge/contracts` `14` / `406`; `@flowforge/workflow-core` `7` / `389`; `@flowforge/database` `11` / `134`; `@flowforge/api` `4` / `16`; `@flowforge/worker` `6` / `35`; `@flowforge/web` `5` / `20`).
  - Double consecutive live integration runs passed against `flowforge_test` + Redis DB `/1`: `@flowforge/database` `8` files / `83` tests, `@flowforge/worker` `3` files / `13` tests (including live PostgreSQL LLM invocation ledger/recovery), `@flowforge/api` `2` files / `8` tests (`104` distinct live tests across `13` files).
  - Compiled deterministic cross-process API + Worker E2E passed (`PENDING -> COMPLETED`, `checkpointCount: 3`, `eventCount: 8`, `outboxStatus: PROCESSED`).
  - Opt-in live Gemini E2E guard verified fail-closed (`EXIT 1`: `NOT RUN: Set FLOWFORGE_LIVE_LLM=1`); real cross-process Gemini E2E then passed against `gemini-3.8-flash` (`EXIT 0`: `provider: gemini`, `model: gemini-3.8-flash`, `hasResponseText: true`, `responseLength: 5`, `containsExpectedReady: true`, `usage: { inputTokens: 15, outputTokens: 1, totalTokens: 87 }`, `invocationStatus: COMPLETED`, `checkpointCount: 3`, `eventCount: 11`, `outboxStatus: PROCESSED`) — zero API keys stored or logged.
  - Real-provider run caught and resolved 3 E2E script details (`getTestRedisUrl` export name, API `AUTH_*` startup env vars, and `maxTokens: 1024` / `LLM_REQUEST_TIMEOUT_MS: 120000` because `gemini-3.8-flash` consumes thinking tokens inside `max_output_tokens`). Also confirmed clean `HTTP 503` handling (`LLM_PROVIDER_FAILED`, `attemptsMade: 1`, no silent retry storm).
- **Known Limitations**:
  - Conservative false-unknown window exists if a worker crashes after committing `REQUEST_STARTED` and before sending the HTTP request; client-side `AbortSignal` cannot prove provider-side cancellation.
  - Thinking models count thought tokens against `max_output_tokens` and `total_tokens` (thought traces and thought-token breakdowns remain hidden by design).
  - Stateless single-request text generation only (no streaming, tool/function calling, grounding, code execution, MCP tools, multi-turn loops, `CONDITION` branching, or SSE streaming). Interactive Chrome E2E and remote GitHub Actions CI were not run in this pass.

### Milestone 3D-B.1 — Execution Reliability and Authentication Hardening

- **Date**: 2026-12-22
- **Status**: `COMPLETED` (with documented retry-exhaustion limitation)
- **Scope**: Fix indefinitely `PENDING` unsupported workflow executions via shared `@flowforge/workflow-core` runtime compatibility validation, HTTP `422 WORKFLOW_RUNTIME_UNSUPPORTED` admission checks, defensive worker `PENDING -> FAILED` preflight rejection, and consistent `OriginValidationGuard` hardening across `POST /api/v1/auth/{register,login,refresh,logout}` + production config enforcement.
- **Files Created**:
  - `packages/workflow-core/src/runtime-compatibility.ts`, `packages/workflow-core/test/runtime-compatibility.spec.ts`
  - `apps/api/test/auth-origin-matrix.spec.ts`, `apps/api/test/integration/auth-origin-live.spec.ts`, `apps/api/test/integration/execution-admission.spec.ts`
  - `apps/worker/test/integration/preflight-rejection.spec.ts`
  - `apps/web/test/runtime-compatibility-ui.spec.tsx`
- **Files Modified**:
  - `packages/workflow-core/src/index.ts`
  - `packages/database/src/errors/repository-errors.ts`, `src/execution/{execution.repository,execution-lifecycle,execution-lifecycle-types,execution-events}.ts`, `src/index.ts`
  - `packages/database/test/execution-repository.spec.ts`, `test/integration/{execution-outbox,execution-lifecycle-history,outbox-delivery-lifecycle,approval-request-lifecycle,node-execution-checkpoints}.spec.ts`
  - `apps/api/.env.example`, `src/common/filters/http-exception.filter.ts`, `src/config/api-config.ts`, `src/auth/guards/origin-validation.guard.ts`, `src/auth/auth.controller.ts`
  - `apps/worker/src/runtime/{linear-graph-planner,deterministic-workflow-runner}.ts`, `scripts/verify-live-llm-e2e.mjs`, `test/integration/execution-runtime.spec.ts`
  - `apps/web/src/lib/{errors,api-client}.ts`, `src/components/{ui,ExecutionLaunchCard}.tsx`, `src/components/editor/{graph-operations,WorkflowEditor}.tsx`, `test/{llm-workflow-ui,workflow-editor,workflows-and-executions}.spec.tsx`
  - Docs: `README.md`, `ARCHITECTURE.md`, `TECHNICAL_DECISIONS.md`, `DEVELOPMENT_PLAN.md`, `DEVELOPMENT_LOG.md`, `CHANGELOG.md`
- **Verification**: `[AGENT-LOCAL]`
  - Isolated snapshot against commit `2461584`: `pnpm install --frozen-lockfile`, `format:check`, `lint:root`, `lint`, `db:validate`, `build`, `typecheck`, all 6 `typecheck:test`, and `pnpm run test` passed (`50` files / `1,023` offline tests: `@flowforge/contracts` `14`/`406`, `@flowforge/workflow-core` `8`/`394`, `@flowforge/database` `11`/`135`, `@flowforge/api` `5`/`25`, `@flowforge/worker` `6`/`39`, `@flowforge/web` `6`/`24`).
  - All `6` committed Prisma migrations deployed and verified `up to date` against a disposable `postgres:17-alpine` (`17.11`) container matching committed CI.
  - Full live PostgreSQL 17 + Redis 7.4 integration verification ran against the combined working tree (`database` `9`/`87` × 2, `worker` `5`/`19` × 2, `api` `5`/`16` × 2 = `19` files / `122` distinct live tests + cross-process E2E exit `0`).
  - Review fixes verified: `loadPinnedWorkflowVersion` enclosed inside preflight deterministic error boundary, `persistPendingPreflightRejection` and version-lookup persistence errors sanitized (no raw DB strings in errors/logs/BullMQ `failedReason`), explicit `Retry Compatibility Check` button added to `ExecutionLaunchCard` with per-version cache invalidation and stale-response protection, and 4-runner live race assertions tightened to exact `1` `UnsupportedWorkflowShapeError` + `3` `ALREADY_TERMINAL` `FAILED` outcomes.
- **Known Limitations**:
  - Multi-tab concurrent `/auth/refresh` races still rely on single-flight client coalescing per tab; two independent tabs racing simultaneously with the same rotated cookie may trigger family-wide replay revocation by design.
  - Historical `PENDING` executions created before Phase 3D-B.1 are NOT auto-mutated; inspect and safely drain them via the worker preflight path or a reviewed operator script after backup.
  - If repeated transient DB outages exhaust configured BullMQ retries during preflight rejection, the execution can remain `PENDING` while the BullMQ job sits in `failed` until a reconciliation sweep is added.

### Milestone 3E-A — Secure Document Ingestion & Vector Retrieval Foundation (incl. 3E-A.1–3E-A.4)

- **Date**: 2026-12-27
- **Status**: `COMPLETED` (Committed at `41368e8`, GitHub Actions passed, local PostgreSQL cutover completed, live Gemini RAG acceptance passed)
- **Scope**: Implement workspace-scoped document upload, private local storage, PostgreSQL + `pgvector` persistence (`vector(768)`), transactional outbox dispatch (`DOCUMENT_INGESTION_REQUESTED`), BullMQ ingestion queue (`flowforge-document-ingestion`), local PDF/TXT/MD extraction (`unpdf@3.1.0`), deterministic page-aware chunking (`2000`/`200`), official `@google/genai` `gemini-embedding-2` adapter (per-chunk calls with bounded concurrency `3`, task-prefixed input text, no fallback to `gemini-embedding-001`), worker-side exact cosine retrieval repository (`DocumentRetrievalRepository`), `/app/documents` frontend Document Library, and Phase 3E-A.1 hardening (final-attempt terminal failure handling, `'skipped_failed'` outcome, workspace-keyed Document UI isolation, pre-buffering upload auth + dynamic `DOCUMENT_MAX_BYTES` HTTP `413`, batched multi-row vector inserts, coordinated embedding cancellation & secret redaction, PDF page-count pre-check + proxy cleanup, and repo-root storage containment).
- **Files Created**:
  - `packages/contracts/src/document/document-contracts.ts`, `packages/contracts/test/document-contracts.spec.ts`
  - `packages/database/prisma/migrations/20261220140000_add_documents_and_pgvector/migration.sql`
  - `packages/database/src/document/document-types.ts`, `document.repository.ts`, `document-retrieval.repository.ts`
  - `packages/database/src/storage/document-storage.ts`, `document-file-validation.ts`
  - `packages/database/test/document-storage.spec.ts`, `packages/database/test/integration/documents-pgvector.spec.ts`
  - `apps/api/src/documents/document-upload.guards.ts`, `documents.service.ts`, `documents.controller.ts`, `documents.module.ts`, `apps/api/test/document-upload-guards.spec.ts`, `apps/api/test/integration/documents-api.spec.ts`
  - `apps/worker/src/llm/gemini-embedding-provider.ts`
  - `apps/worker/src/ingestion/document-extractor.ts`, `document-chunker.ts`, `document-ingestion-queue.ts`, `document-ingestion-relay.ts`, `document-ingestion-processor.ts`, `index.ts`
  - `apps/worker/scripts/verify-live-rag-e2e.mjs` (`test:live-rag`)
  - `apps/worker/test/document-ingestion.spec.ts`, `apps/worker/test/verify-live-rag-safety.spec.ts`, `apps/worker/test/integration/document-ingestion-pipeline.spec.ts`
  - `apps/web/src/app/app/documents/page.tsx`, `apps/web/test/documents-page.spec.tsx`
- **Files Modified**:
  - `docker-compose.yml` & `.github/workflows/ci.yml` (`pgvector/pgvector:1.0.0-pg17-trixie`)
  - `packages/contracts/src/index.ts`
  - `packages/database/prisma/schema.prisma`, `src/client.ts`, `src/access/workspace-access.ts` (`document:read`, `document:upload`), `src/outbox/outbox-event-types.ts`, `src/index.ts`, `test/workspace-access.spec.ts`
  - `apps/api/package.json` (`@types/multer@2.3.0`), `.env.example`, `src/app.module.ts`, `src/config/api-config.ts`, `src/database/database.module.ts`, `src/common/filters/http-exception.filter.ts`, `src/common/serializers/domain-serializers.ts`
  - `apps/worker/package.json` (`unpdf@3.1.0`, `test:live-rag`), `.env.example`, `src/config/worker-config.ts`, `src/llm/index.ts`, `src/worker-service.ts`, `test/async-execution-pipeline.spec.ts`, `test/integration/async-outbox-bullmq.spec.ts`
  - `apps/web/src/lib/api-client.ts`, `src/components/AppShell.tsx`, `src/components/ui.tsx`
  - `pnpm-lock.yaml`
  - Docs: `README.md`, `ARCHITECTURE.md`, `TECHNICAL_DECISIONS.md`, `DEVELOPMENT_PLAN.md`, `DEVELOPMENT_LOG.md`, `CHANGELOG.md`
- **Verification**: `[AGENT-LOCAL]`
  - R1–R9 independent-review corrections plus final reliability & CI stabilization (Fixes A–E) implemented:
    - R1/R2/R6/R7/R8/R9 (accepted): `DocumentUploadPermissionGuard` reads `AuthenticatedRequest.actor` (redundant route-level `JwtAuthGuard` removed); duplicate chunk index/ID/dimension rejection + strict `INSERT` with inserted-row-count assertion; same-workspace upload/GET and manual-refresh/poll race fixes; segment-aware `isPathInsideDirectory`; explicit `assertTestDatabaseUrl`/`assertTestRedisUrl` in `verify-live-rag-e2e.mjs`; schema EOF blank line removed, queue-name collision check added, and configurable upload-size UI messaging aligned.
    - Fix A (durable bounded recovery + targeted recovery corrections): `scheduleExpiredDocumentRecovery` checks authoritative PostgreSQL state + DB-clock `isLeaseActive`, treats retained Redis `completed`/`failed` jobs as non-proof of DB completion, inspects the **complete** bounded set of deterministic recovery job IDs (`doc-recover-${id}`, `-r2`, `-r3`, `DEFAULT_MAX_RECOVERY_CYCLES = 3`, `removeOnComplete`/`removeOnFail` retained 24h) before scheduling—returning `already_scheduled` if ANY non-terminal job exists, advancing strictly to `highestTerminalCycle + 1` (never restarting cycle 1 when an earlier terminal job was removed), and executing a single atomic locked transaction `markExpiredDocumentRecoveryExhausted` bound to the exact observed expired `(leaseOwner, leaseToken)` when the final bounded cycle is terminal (`RECOVERY_EXHAUSTED`, never overwriting `PENDING_INGESTION`, `READY`, `FAILED`, renewed leases, or replaced leases even if expired); recovery jobs (`isDocumentRecoveryJobId`) throw `DocumentRecoveryDeferredError` (or `UnrecoverableError` on final attempt) instead of falsely completing on `skipped_active_lease`.
    - Fix B (fairness): Added keyset-paginated `findExpiredProcessingDocuments(limit, afterCursor)` ordered by `("leaseExpiresAt" ASC, "id" ASC)` and wrap-around cursor `expiredDocScanCursor` in `FlowForgeWorkerService`.
    - Fix C (DB error sanitization): Added allowlisted cause-free `DocumentDatabaseError`, `DocumentRecoveryDeferredError`, `sanitizeWorkerQueueError`, and `safelyMarkDocumentFailed`, wrapping `claimDocumentForIngestion`, `markDocumentFailed`, `releaseDocumentLeaseForRetry`, `finalizeDocumentReadyWithChunks`, malformed `schemaVersion` messages, and the BullMQ worker callback boundary.
    - Fix D (frontend test contention): Configured `maxWorkers: 2` in `apps/web/vitest.config.ts` (without increasing global timeouts, skipping tests, or disabling Turbo parallelism).
    - Fix E (Redis test cleanup): Obliterated and closed `flowforge-doc-unused-${runSuffix}` in `async-outbox-bullmq.spec.ts` `finally` block after `recoveryService.stop()`.
  - The Linux verification pipeline ran in disposable containers on an internal network with no published ports. The runner used Node 26 and pnpm 12.16.1 with PostgreSQL 17, pgvector 1.0.0 and Redis 7.4.
    - `format:check`, `lint:root` (clean repo without temporary E2E script), `lint` (`6/6`), `db:validate`, `build` (`6/6`), `typecheck` (`9/9`), and all `6` package `typecheck:test` scripts passed (`exit 0`).
    - Standard `pnpm run test` passed (`56/56` files, `1,073/1,073` tests, `exit 0`).
    - Two consecutive uncached `pnpm exec turbo run test --force` runs passed (`56/56` files, `1,073/1,073` tests each, `exit 0`, `database` `1.06s`/`1.21s`, `api` `2.04s`/`2.39s`, `worker` `2.32s`/`2.57s`, `web` `8.05s`/`8.18s`).
    - All `7/7` migrations applied cleanly (`db:migrate:status`: `up to date`, `vector 1.0.0`, `datcollversion = 2.41 === actual_version = 2.41`, `0` mismatched collations).
    - **`127/127`** distinct live integration tests across `19` files passed **twice consecutively** (`@flowforge/database` `9`/`89` × 2, `@flowforge/worker` `5`/`21` × 2, `@flowforge/api` `5`/`17` × 2, all `exit 0`); deterministic cross-process E2E passed (`exit 0`); isolated Redis DB `/1` `DBSIZE` returned **`0` → `0`**; all `7` PostgreSQL tables had **`0`** residual rows. `test:live-rag` was NOT RUN per instructions.
- **Known Limitations**:
  - `FLOWFORGE_LIVE_RAG=1` real `gemini-embedding-2` API execution has NOT been run (requires confirmed revocation of the previously exposed key and a fresh rotated worker-only `GEMINI_API_KEY`).
  - Reusing an existing database volume across Linux distributions may require a collation compatibility review. Fresh disposable databases do not validate upgrades of existing installations.
  - Without a persistent PostgreSQL `recoveryAttempts` column (no migration introduced in this phase), bounded recovery cycle history lives in BullMQ/Redis (`removeOnComplete`/`removeOnFail` retained `24h` / `1,000` jobs). If Redis loses/evicts ALL recovery history across cycles `1..maxCycles` simultaneously while PostgreSQL remains expired `PROCESSING`, the scheduler cannot distinguish that from a fresh expired document and restarts at cycle `1`.
  - On Windows, parallel builds in a synced directory caused file access delays and test timeouts. The same tests passed on an isolated Linux filesystem.
  - Scanned/image-only PDFs fail explicitly with `OCR_NOT_SUPPORTED` (no OCR).
  - Local private filesystem storage (`FLOWFORGE_STORAGE_ROOT`) is single-host; source-repository containment applies when the `pnpm-workspace.yaml` marker is present (in standalone container images without the marker, absolute-path, non-symlink, traversal-free, and UUID-key protections apply). POSIX `0600`/`0700` modes are advisory on Windows (NTFS ACLs govern access).
  - Exact parameterized cosine search scans the eligible rows. Changing embedding model or dimensions requires re-embedding existing documents.
  - At this point the retrieval node was still pending. Later entries cover its implementation.

---

## 4. Retrieval and generation history

### Milestone 3E-B.1 — RAG Workflow Node Contracts & Static Validation

- **Date**: 2026-12-27
- **Status**: `COMPLETED`
- **Scope**: Introduce `RAG` as a first-class workflow node across `@flowforge/contracts` and `@flowforge/workflow-core` static validation while preserving runtime incompatibility (`linear-v1`) until worker retrieval execution is built in Phase 3E-B.2.
- **Verification**: `[AGENT-LOCAL]` — see Phase 3E-B.1 report for exact test/typecheck/lint/build results.
- **Known Limitations**:
  - `RAG` is statically valid and publishable (`checks_passed`) but explicitly rejected at API execution admission (`422 WORKFLOW_RUNTIME_UNSUPPORTED`) and worker preflight (`UnsupportedNodeOperationError`) until Phase 3E-B.2.
  - Downstream `LLM` grounding combining original question + retrieved context currently uses an intermediate `TRANSFORM` `template_string` node (`INPUT → RAG → TRANSFORM → LLM → OUTPUT`) so `LlmNodeConfigSchema` stays untouched and untrusted document content never enters `systemInstruction`.
  - No frontend editor button/inspector for `RAG` yet (deferred to Phase 3E-B.2+).

### Milestone 3E-B.2 — RAG Worker Execution Engine

- **Date**: 2026-12-27
- **Status**: `COMPLETED`
- **Scope**: Enable grounded `INPUT → RAG → TRANSFORM → LLM → OUTPUT` execution inside `apps/worker` and `linear-v1` runtime compatibility while keeping all other RAG shapes (`INPUT → RAG → LLM → OUTPUT`, `INPUT → RAG → OUTPUT`, `INPUT → RAG → TRANSFORM → OUTPUT`, branching RAG) rejected. Add deterministic `, c."id" ASC` tie-breaker in `DocumentRetrievalRepository.searchSimilarChunks`, implement `RagNodeExecutor` (`resolveRagQueryText`, authoritative `context.workspaceId`, `GeminiEmbeddingProvider.embedQuery`, `DocumentRetrievalRepository.searchSimilarChunks`, sanitized header/separator bounded context assembly, cosine drift validation/clamping, metadata check across all returned rows, `RagRetrievalResultSchema` validation, secret/SQL redaction without raw `cause`), add `RAG_PROVIDER_NOT_CONFIGURED`/`RAG_PROVIDER_FAILED`/`RAG_RETRIEVAL_FAILED` error classes and queue mappings, and wire into `DeterministicWorkflowRunner` and `FlowForgeWorkerService`.
- **Verification**: `[AGENT-LOCAL]` — see Phase 3E-B.2 report for exact offline, live PostgreSQL 17/pgvector, and live API/worker integration results.
- **Known Limitations**:
  - `DeterministicWorkflowRunner` marks `Execution` terminal `FAILED` on `RAG` errors, so BullMQ maps `RAG_*` errors to `UnrecoverableError` to prevent duplicate `ALREADY_TERMINAL` retries; fine-grained `retryable` metadata is preserved on `ExecutionFailureInput` for observability.
  - Crash window between completing read-only `embedQuery`/retrieval and committing `completeNodeAttempt` causes safe re-execution on attempt 2 during expired-lease recovery; `COMPLETED` `RAG` checkpoints are reused with zero re-embedding or re-retrieval.
  - `LLM_PROMPT_LITERAL_MAX_LENGTH` (`10,000`) bounds authored literals only; resolved reference prompts passed into `LLM` via `TRANSFORM` do not enforce a runtime character cap beyond `MAX_NODE_OUTPUT_BYTES` (`256 KiB`).

### Milestone 3E-B.2.1 — RAG Runtime Hardening

- **Date**: 2026-12-27
- **Status**: `COMPLETED`
- **Scope**: Address five review findings on Phase 3E-B.2: (1) minimize `ExecutionJobOutcome` in BullMQ return values and `QueueEvents` to `{ action, executionId, outboxEventId, status, reason? }`; (2) enforce grounded RAG data-flow validation (`UNGROUNDED_RAG_WORKFLOW`) in `validateWorkflowRuntimeCompatibility` covering literal and reference queries, last-write-wins `TRANSFORM` rule resolution, and LLM prompt sourcing; (3) add real BullMQ + Redis + PostgreSQL 17/pgvector integration suite (`rag-outbox-bullmq.spec.ts`) verifying E2E execution, Redis/log minimization, duplicate delivery, cross-workspace isolation, checkpoint reuse, empty retrieval, and terminal failures; (4) disable `@google/genai`'s hidden 5-attempt `embedContent` retry loop (`httpOptions.retryOptions.attempts = 1`) and add bounded abort-aware equal-jitter in-process retries (`3` attempts) for transient read-only RAG embedding/retrieval calls without retrying permanent errors or changing uncertain LLM rules; (5) introduce and enforce `RAG_RESOLVED_PROMPT_MAX_CHARS = 40,000` on grounded RAG workflows before `LlmInvocation` creation while leaving non-RAG workflows untouched.
- **Verification**: `[AGENT-LOCAL]` — see Phase 3E-B.2.1 report for exact test/typecheck/lint/build and patch integrity metadata.
- **Known Limitations**:
  - Worst-case transient embedding timeout wall-clock is `3 × embeddingRequestTimeoutMs + <= 600ms` backoff (still bounded and cancelled immediately on lease loss).
  - Non-RAG reference prompts remain bounded only by `MAX_NODE_OUTPUT_BYTES` (`256 KiB`).

### Milestone 3E-B.2.2 — Targeted Correctness Fixes (Literal Boundary & Fail-Closed Retry Classification)

- **Date**: 2026-12-27
- **Status**: `COMPLETED`
- **Scope**: (1) Replace `contiguousRun.includes(needle)` in `packages/workflow-core/src/runtime-compatibility.ts` with Unicode word-boundary matching (`[\p{L}\p{M}\p{N}_]`, surrogate-pair aware) so literal `"text"` no longer matches `"Context:"` while preserving multi-segment contiguous runs, punctuation, and Unicode queries; (2) add optional `transientNetwork` flag on `EmbeddingProviderError` (`GeminiEmbeddingProvider`) without changing existing document-ingestion `retryable` semantics, and tighten `RagNodeExecutor` to retry **only** explicitly transient embedding errors (`EMBEDDING_RATE_LIMITED`, `EMBEDDING_TIMEOUT`, `EMBEDDING_PROVIDER_UNAVAILABLE` with HTTP `5xx` or `transientNetwork: true`) and established transient Prisma/PostgreSQL/socket codes (`P1001`/`P1002`/`P1008`/`P1017`/`P2024`/`P2034`, SQLSTATE `08000`/`08001`/`08003`/`08004`/`08006`/`40001`/`40P01`/`53300`/`55P03`/`57P01`/`57P02`/`57P03`, socket `ECONNRESET`/`ECONNREFUSED`/`ETIMEDOUT`/`EPIPE`/`EAI_AGAIN`/`UND_ERR_*`), failing closed on all unknown, domain, syntax, and programming errors.
- **Verification**: `[AGENT-LOCAL]` — see Phase 3E-B.2.2 report for exact verification counts and patch integrity metadata.

### Milestone 3E-B.3A — Grounded Answer Generation & Citation Verification

- **Date**: 2026-12-28
- **Status**: `COMPLETED`
- **Scope**: Add opt-in `responseMode: 'grounded_rag_answer'` on `LlmNodeConfigSchema` (restricted to grounded `INPUT → RAG → TRANSFORM → LLM → OUTPUT` in `linear-v1`), strict grounded-answer/citation Zod contracts and JSON Schema in `@flowforge/contracts/src/workflow/node-configs/grounded-answer.ts`, Interactions API `response_format` support in `GeminiLlmProvider`, deterministic `source-N` citation verification and metadata resolution strictly from persisted `RAG` checkpoints (`apps/worker/src/runtime/grounded-answer-verifier.ts`), PostgreSQL cross-workspace `READY` chunk ownership verification, deterministic empty-retrieval `INSUFFICIENT_EVIDENCE` short-circuit (`0` LLM calls), `GROUNDED_ANSWER_INVALID` sanitized terminal error (`UnrecoverableError`), and consistent citation re-validation across `RESPONSE_STORED` and `COMPLETED` recovery (zero schema/migration changes).
- **Verification**: `[AGENT-LOCAL]` — see Phase 3E-B.3A report for exact test/typecheck/lint/build and patch integrity metadata.
- **Known Limitations**:
  - Citation membership validation proves cited `source-N` IDs map to included workspace-scoped `READY` chunks from the `RAG` checkpoint; it does not prove semantic factual entailment.
  - Prompt delimiters and grounding system instructions are defense-in-depth rather than a complete guarantee against prompt injection.
  - At this milestone, full RAG authoring, a citation viewer and structured live verification remained open.

### Milestone 3E-B.3A.1 — Grounded Answer Security & Recovery Hardening

- **Date**: 2026-12-28
- **Status**: `COMPLETED`
- **Scope**: Address four independent-review findings on top of Phase 3E-B.3A without schema/migration changes: (1) move authoritative PostgreSQL verification (`GroundedSourceVerifier`, `verifyGroundedRagCheckpointAgainstDatabase`) of **all** included `RAG` chunks (including uncited ones), exact `Document`/`DocumentChunk` content & metadata, canonical `assembleRagContextFromChunks` context equality, and recovered `TRANSFORM` prompt consistency strictly **before** `beginInvocation()` and `generateText()`; (2) remove silent skipping when `documentChunk.findMany` is unavailable so non-empty grounded checkpoints fail closed with `SOURCE_VERIFIER_UNAVAILABLE`, while preserving empty-retrieval `INSUFFICIENT_EVIDENCE` short-circuiting and uncertain `REQUEST_STARTED`/`OUTCOME_UNKNOWN` recovery (including when upstream `INPUT`/`RAG`/`TRANSFORM` checkpoints were altered during crash); (3) validate `COMPLETED` `INPUT`, `RAG`, `TRANSFORM`, and `LLM` checkpoints on recovery (`verifyRecoveredGroundedLlmNodeOutput`, `text === grounded.answer`, authoritative `citations`/`sources`, and durable `LlmInvocation.response` equality) with zero duplicate external calls; (4) fix stale BullMQ `getJob()` snapshot polling in `async-outbox-bullmq.spec.ts` and `grounded-rag-bullmq.spec.ts` by re-fetching the job after observing terminal Redis state.
- **Verification**: `[AGENT-LOCAL]` — see Phase 3E-B.3A.1 report for exact offline, live PostgreSQL 17/pgvector, repeated BullMQ run, quality-gate, and cumulative patch checksum results.

### Milestone 3E-B.3A.2 — Final Grounded Recovery Consistency Fixes

- **Date**: 2026-12-30
- **Status**: `COMPLETED`
- **Scope**: Close two remaining recovery consistency gaps on top of Phase 3E-B.3A.1 without schema/migration changes: (1) add explicit `OUTPUT` checkpoint verification in `verifyRecoveredCompletedNodeCheckpoint` (`OUTPUT_INTEGRITY_MISMATCH`) recomputing expected output from the pinned `OUTPUT` executor config and verified upstream outputs via canonical JSON before `completeExecution` without silently overwriting corrupted checkpoints; (2) harden `COMPLETED` grounded `LLM` checkpoint verification to require `LlmInvocation.status === COMPLETED` (rejecting missing repo capability, missing rows, `FAILED`, `RESPONSE_STORED`, unexpected states, null/malformed responses, and provider/model/`providerResponseId` mismatches) with full canonical `GroundedLlmNodeOutput` comparison for non-empty retrieval, exact `buildEmptyRetrievalGroundedOutput()` equality with zero invocation rows for empty retrieval, and preserved `REQUEST_STARTED -> OUTCOME_UNKNOWN` / `OUTCOME_UNKNOWN` non-replay handling.
- **Verification**: `[AGENT-LOCAL]` — see Phase 3E-B.3A.2 report for exact offline, live PostgreSQL 17/pgvector/BullMQ, quality-gate, and cumulative patch checksum results.

---

## 5. Progress Update Template

Future progress entries in this log must adhere to the following template:

```markdown
### Milestone [ID] — [Title]

- **Date**: YYYY-MM-DD
- **Status**: COMPLETED | IN PROGRESS | BLOCKED | DEFERRED
- **Summary**: Concise description of what was implemented or modified.
- **Paths Changed**:
  - `path/to/file1.ts`
  - `path/to/file2.ts`
- **Tests Executed**:
  - Command: `pnpm --filter <package> test`
  - Result: X test suites passed, Y tests passed, duration Zs
- **Verification Type**: [AGENT-LOCAL] | [DEV-LOCAL] | [REMOTE-CI] | [MANUAL-BROWSER]
- **Known Limitations / Open Issues**: Honest assessment of deferred capabilities or edge cases.
- **Next Step**: Immediate next milestone or remediation item.
```
