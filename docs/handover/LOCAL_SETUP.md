# Local setup

Use Node 26, pnpm 12.16.1 and a dedicated PostgreSQL 17 database with pgvector plus Redis 7.4. Start from the workspace root. Keep dependencies and generated files out of commits.

## Development services

Run `pnpm install --frozen-lockfile`. Inspect `docker-compose.yml` before starting it. It uses fixed container and volume names and loopback ports 5432 and 6379. Use it only on a dedicated development setup with unused names, volumes and ports. If these conflict, provision separate project services and set the appropriate URLs. Never point integration commands at development services.

```powershell
docker compose -f docker-compose.yml up -d postgres redis
```

## Process environments

Use the package `.env.example` files as a key reference. Supply actual values through the appropriate process environment or private, ignored files. Do not overwrite an existing environment. The Node entry points read `process.env`. If using private files, pass the appropriate `--env-file` to Node explicitly.

| Process           | Required configuration for the demo                                                                                                                                                                                                                               |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Database commands | Set `DATABASE_URL` to the dedicated development database. The Compose development database is `flowforge_dev`.                                                                                                                                                    |
| API               | Set `DATABASE_URL`, `AUTH_JWT_SECRET` (new random value, at least 32 characters), `AUTH_JWT_ISSUER`, `AUTH_JWT_AUDIENCE`, `AUTH_TRUSTED_ORIGINS` (e.g. `http://localhost:3000`) and `FLOWFORGE_STORAGE_ROOT`. Use `AUTH_COOKIE_SECURE=false` only for local HTTP. |
| Worker            | Set the same `DATABASE_URL` and `FLOWFORGE_STORAGE_ROOT`, plus the dedicated `REDIS_URL`. Leave `GEMINI_API_KEY` and `GEMINI_MODEL` both unset for deterministic workflows. Approved real generation and embedding work needs both.                               |
| Web               | Set `NEXT_PUBLIC_API_BASE_URL` to `http://localhost:4000/api/v1` before startup or build. Never put private values in public variables.                                                                                                                           |

Choose an absolute storage directory outside the repository, accessible to both API and worker. Use private permissions. Keep model credentials out of API and web shells.

## Offline research

Set `$env:FLOWFORGE_AGENT_MODE="demo"` in both nonproduction API and worker shells before starting processes. Leave model credentials unset. Use separate storage and data services for the demo. See the [two-paper walkthrough](AGENTIC_AI_ROADMAP.md#demonstrate-the-assistant-without-paid-calls).

## Build and start

Inspect the migration target first. Deploy the checked-in migrations only to the intended project database.

```powershell
pnpm --filter @flowforge/database db:validate
pnpm --filter @flowforge/database db:migrate:status
pnpm --filter @flowforge/database db:migrate:deploy
pnpm run build
```

Pending migrations are expected on a new database. Investigate drift or failed migrations before deployment. The build generates the Prisma client. Run these processes in separate configured terminals.

```powershell
node apps/api/dist/main.js
node apps/worker/dist/main.js
pnpm --filter @flowforge/web dev
```

Check `GET http://localhost:4000/api/v1/health`, register at `http://localhost:3000` and create a workspace. Without credentials use deterministic workflows or the [isolated fake check](TESTING_AND_SECURITY.md). Stop only processes you started. Preserve existing volumes.
