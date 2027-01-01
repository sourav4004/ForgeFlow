# Verification and security

## Agent checks

The Phase 4 offline run passed 1,228 tests across 71 files. The disposable suites passed 90 database, 50 worker and 22 API cases with eight migrations. The 20 synthetic questions achieved full expected document coverage and 21 verified citations. All in-scope papers are relevant for each answerable case, so these retrieval scores provide little information about ranking.

Run the [fixture evaluation](AGENTIC_AI_ROADMAP.md#reproduce-evaluation) on an empty migrated instance before starting services. Use deterministic demo mode for browser tests. Automated tests cover Gemini request envelopes with injected clients. Live mode requires independent spending approval.

## Offline gates

Use the [README commands](../../README.md#verification). Run test typechecks for contracts, workflow-core, database, API, worker and web. Standard CI tests the safety guards with synthetic inputs. It never invokes a live grounded run.

The Phase 3E checkpoint passed 1,142 offline tests across 62 files. Contracts contributed 426, workflow-core 402, database 145, worker 108, API 29 and web 32. These are regression counts, not retrieval or answer-quality measurements.

## Disposable service integration

Use a separate runner with the frozen workspace dependencies, generated Prisma client and built packages. Exclude credentials, private files and local overrides. Finish downloads first. Attach only to a dedicated internal Docker network with no published ports, no host mounts and no default route. Give new PostgreSQL 17 with pgvector and Redis 7.4 instances temporary storage and private aliases `postgres` and `redis`. Check the network and identities before writing.

Set `DATABASE_URL` and `FLOWFORGE_TEST_DATABASE_URL` to the dedicated `flowforge_test` database on `postgres:5432`. Set `FLOWFORGE_TEST_REDIS_URL` to Redis database 2 on `redis:6379`. Leave all AI credentials unset. Apply migrations only to the new test instance.

```sh
pnpm --filter @flowforge/database db:migrate:deploy
pnpm --filter @flowforge/database test:integration
pnpm --filter @flowforge/worker test:integration
pnpm --filter @flowforge/api test:integration
```

The unchanged Phase 3E runtime passed 90 database, 33 worker and 18 API integration tests on PostgreSQL 17.12, pgvector 1.0.0 and Redis 7.4.12 with seven migrations. The worker suite also passed a second consecutive run. The 141 distinct cases include duplicate jobs, checkpoint tampering, stored responses, workspace isolation and Redis payload minimization. No live AI service was involved.

## Synthetic grounded check

Use a fresh empty disposable database with the same migrations. The check accepts only the passwordless connection `postgresql://postgres@postgres:5432/flowforge_test` inside the isolated test environment. Never expose this service. No background worker or relay should share it. Run from the built workspace with all live flags unset.

```sh
FLOWFORGE_DISPOSABLE_TEST=1 \
FLOWFORGE_TEST_DATABASE_URL=postgresql://postgres@postgres:5432/flowforge_test \
pnpm --filter @flowforge/worker test:live-grounded --fake
```

This starts the real API on an ephemeral loopback port, registers a synthetic account and uploads a random fact. It publishes and admits workflows over HTTP, then invokes worker processors directly for its own identifiers. The separate integration suite covers BullMQ delivery. Fake SDK clients exercise both Gemini adapters, pgvector search, structured parsing, citation provenance, a missing fact and an empty second workspace. Inspect the sanitized mode, counts, result and cleanup status. A failed run must be investigated before any repeat.

The check refuses CI and conflicting modes. A real run requires separate spending approval, a dedicated runner with tightly controlled provider access, explicit `FLOWFORGE_LIVE_GROUNDED_RAG=1`, the disposable flag, a worker-only API key, a compatible `GEMINI_MODEL` and omission of `--fake`. It is **PENDING LIVE PROVIDER VERIFICATION**.

Limits are four embedding attempts, two generations, 512 maximum output tokens per generation, 4,096 input characters per embedding or combined prompt and instruction, 20-second request timeouts and a two-minute dispatch window. SDK retries are disabled. A rejected SDK call blocks further dispatch. These bound requests and generated tokens. Actual billing depends on the model.

Only the synthetic account, its named workspaces, associated records and temporary storage are cleaned up. Inspect the isolated database after a failed run. Dispose of only the resources created for that run. Never reset databases or flush shared Redis.

## Review boundaries

Keep credentials and environment files out of commits. Do not log model requests, raw provider errors, authorization headers, document content or answers. Verify every cited ID against the actual supplied passages, and review answer support separately. Recheck authorization whenever evidence is fetched.
