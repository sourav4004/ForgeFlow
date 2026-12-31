# ForgeFlow

ForgeFlow is an AI research and knowledge assistant under development. Its first working capability is answering a question from documents in a private workspace. The worker retrieves passages, requests a structured answer and checks every cited source against the passages it supplied.

The next goal is a conversational assistant that can choose tools, compare papers, refine searches and explain gaps in the evidence. Today the retrieval and generation steps run in a predefined order.

## What works today

- Register, sign in, create a workspace and upload PDF, Markdown or plain text through the web console. Track ingestion through `READY` or `FAILED`.
- Extract text, chunk it deterministically, generate 768-dimensional Gemini embeddings and search workspace documents by vector similarity.
- Publish and execute a supported linear workflow through the API. Opt into `grounded_rag_answer` to return an answer with document, chunk and page references. Empty retrieval produces an insufficient-evidence result without a generation request.
- Inspect persisted execution status, checkpoints and events. Recovery checks stored evidence and model responses before reuse. An uncertain generation request requires an explicit decision to start again.

The web console supports document and workflow management. Use the API or the [grounded verification example](apps/worker/scripts/verify-live-grounded-rag-e2e.mjs) for the full retrieval graph. The editor does not yet provide complete RAG authoring or a conversational citation viewer.

## How it fits together

| Component                            | Role                                                                                  |
| ------------------------------------ | ------------------------------------------------------------------------------------- |
| Next.js 16 and React 19              | Authenticated workspace, document and execution UI                                    |
| NestJS 12 API                        | Authentication, permissions, uploads, workflow publication and execution requests     |
| TypeScript worker on Node 26         | Ingestion, vector search, Gemini requests and answer verification                     |
| PostgreSQL 17, pgvector and Prisma 7 | Authoritative documents, chunks, embeddings, runs, checkpoints and invocation records |
| Redis 7 and BullMQ                   | Work delivery from a transactional outbox                                             |
| Zod, pnpm workspaces and Turborepo   | Shared contracts, package boundaries and build orchestration                          |

The API records work in PostgreSQL. A relay publishes identifiers to BullMQ. The worker reads the pinned workflow version and workspace-scoped evidence, then writes results to PostgreSQL. See [architecture](ARCHITECTURE.md) for recovery behavior.

## Local development

Use Node 26, pnpm 12.16.1, PostgreSQL 17 with pgvector, and Redis 7.4. Package names, configuration keys and some screens retain the original FlowForge name.

1. Run `pnpm install --frozen-lockfile`. On a fresh development machine with free ports and unused Compose names, `docker compose -f docker-compose.yml up -d postgres redis` starts the local development dependencies. Review the named volumes and ports first.
2. Follow [local setup](docs/handover/LOCAL_SETUP.md) to configure separate API and worker environments. Use a dedicated development database, a new JWT secret and a shared private storage directory outside the checkout. Leave Gemini unset for offline work.
3. In a shell with `DATABASE_URL` pointing to the development database, run the commands below.

```sh
pnpm --filter @flowforge/database db:validate
pnpm --filter @flowforge/database db:migrate:deploy
pnpm run build
```

4. In separate configured terminals run `node apps/api/dist/main.js`, `node apps/worker/dist/main.js` and `pnpm --filter @flowforge/web dev`. Check [API health](http://localhost:4000/api/v1/health) and open [the console](http://localhost:3000).

Real ingestion with embeddings and model generation require worker credentials and can incur charges. The API, UI and offline tests can run without them.

## Verification

```sh
pnpm run format:check
pnpm run lint:root
pnpm run lint
pnpm --filter @flowforge/database db:validate
pnpm run build
pnpm run typecheck
pnpm -r run typecheck:test
pnpm run test
```

[Testing and security](docs/handover/TESTING_AND_SECURITY.md) covers disposable integration services, fake-provider end-to-end verification and the separate live opt-in. Standard CI does not run the live check.

## Security and limits

Keep private files, environment values and model keys outside version control. Grant the worker only the access it needs. Retrieved text is untrusted. PostgreSQL contains sensitive prompts, passages and outputs, so restrict access to it and its backups.

A valid citation identifies an included source. It cannot establish whether every claim follows from that source. Text extraction needs a readable text layer. There is no OCR, hybrid search, autonomous tool loop or conversation memory yet. Real Gemini structured grounded generation still needs separate verification. This is a development checkpoint with no production readiness or model quality claim.

## Roadmap

[Phase 4](docs/handover/AGENTIC_AI_ROADMAP.md) proposes a bounded TypeScript agent in the existing worker, starting with a two-paper comparison and a visible tool timeline. Later work will evaluate retrieval and answer quality, then prioritize memory and search improvements using observed failures. The workflow engine remains supporting infrastructure.

See the [development plan](DEVELOPMENT_PLAN.md), [technical decisions](TECHNICAL_DECISIONS.md), [changelog](CHANGELOG.md) and [developer handover](docs/handover/CODEX_START_HERE.md).
