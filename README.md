# ForgeFlow

ForgeFlow is a research assistant for private documents. Select papers, ask a question and inspect the passages behind a comparison. The worker chooses tools through Gemini function calling or uses a clearly labeled, deterministic demo provider.

**Try the [two-paper demo](docs/handover/AGENTIC_AI_ROADMAP.md#demonstrate-the-assistant-without-paid-calls)**. Set `FLOWFORGE_AGENT_MODE=demo` in the API and worker before uploading documents in an isolated development workspace.

## What works today

- Research in `/app/research` with a live activity timeline, cancellation, cited answers and bounded follow-ups. Reopen the conversation after refresh.

- Register, sign in, create a workspace and upload PDF, Markdown or plain text through the web console. Track ingestion through `READY` or `FAILED`.
- Extract text, chunk it deterministically, generate 768-dimensional Gemini embeddings and search workspace documents by vector similarity.
- Publish and execute a supported linear workflow through the API. Opt into `grounded_rag_answer` to return an answer with document, chunk and page references. Empty retrieval produces an insufficient-evidence result without a generation request.
- Inspect persisted execution status, checkpoints and events. Recovery checks stored evidence and model responses before reuse. An uncertain generation request requires an explicit decision to start again.

For legacy workflows, use the API or the [grounded verification example](apps/worker/scripts/verify-live-grounded-rag-e2e.mjs) for a complete retrieval graph.

## How it fits together

| Component                            | Role                                                                                  |
| ------------------------------------ | ------------------------------------------------------------------------------------- |
| Next.js 16 and React 19              | Authenticated workspace, document and execution UI                                    |
| NestJS 12 API                        | Authentication, permissions, uploads, workflow publication and execution requests     |
| TypeScript worker on Node 26         | Ingestion, vector search, Gemini requests and answer verification                     |
| PostgreSQL 17, pgvector and Prisma 7 | Authoritative documents, chunks, embeddings, runs, checkpoints and invocation records |
| Redis 7 and BullMQ                   | Work delivery from a transactional outbox                                             |
| Zod, pnpm workspaces and Turborepo   | Shared contracts, package boundaries and build orchestration                          |

The API records work in PostgreSQL. An outbox relay publishes identifiers to BullMQ. The worker runs the research loop or a pinned linear workflow. See [architecture](ARCHITECTURE.md) for recovery behavior.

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

A verified citation identifies an included passage. It cannot establish whether every claim follows from that passage. The app requires a readable text layer. OCR, hybrid search and long-term memory are outside this checkpoint. Real Gemini function calling and structured generation still need separate verification.

## Roadmap

Try the [local research demo](docs/handover/AGENTIC_AI_ROADMAP.md) with `FLOWFORGE_AGENT_MODE=demo` on both API and worker, no key and fresh development data. The [offline benchmarks](docs/handover/AGENTIC_AI_ROADMAP.md#reproduce-evaluation) separate a two-paper smoke test, a 46-question agent fixture and passage ranking with pgvector. Gemini reasoning remains unverified. After an interrupted provider request, review the saved question and start a new request only if appropriate. Refresh never retries it.

See the [development plan](DEVELOPMENT_PLAN.md), [technical decisions](TECHNICAL_DECISIONS.md), [changelog](CHANGELOG.md) and [developer handover](docs/handover/CODEX_START_HERE.md).
