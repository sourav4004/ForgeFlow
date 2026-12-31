# Codebase guide

Follow the operation you need to change. Run tests from the owning package and check consumers of any shared contract.

| Task                          | Entry point                                                                                                                                     | Check                                                                             |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Validate uploads              | [API documents](../../apps/api/src/documents/)                                                                                                  | Review guard order, multipart limits, private storage and failure cleanup.        |
| Change extraction or chunking | [Worker ingestion](../../apps/worker/src/ingestion/)                                                                                            | Preserve deterministic IDs, metadata, page limits, leases and finalization.       |
| Investigate search            | [Retrieval repository](../../packages/database/src/document/document-retrieval.repository.ts)                                                   | Check workspace filters, ready state, model, dimensions, ordering and parameters. |
| Change model envelopes        | [Grounded contracts](../../packages/contracts/src/workflow/node-configs/grounded-answer.ts) and [provider adapters](../../apps/worker/src/llm/) | Keep wire schema and stricter local checks aligned.                               |
| Validate graphs               | [Runtime compatibility](../../packages/workflow-core/src/runtime-compatibility.ts)                                                              | Test the four linear shapes and invalid prompt bindings.                          |
| Inspect evidence              | [RAG executor](../../apps/worker/src/runtime/rag-node-executor.ts) and [verifier](../../apps/worker/src/runtime/grounded-answer-verifier.ts)    | Trace source numbering, context truncation, membership and metadata.              |
| Recover a run                 | [Runner](../../apps/worker/src/runtime/deterministic-workflow-runner.ts)                                                                        | Check completed nodes and durable invocation status before dispatch.              |
| Check queue privacy           | [Execution job processor](../../apps/worker/src/consumer/execution-job-processor.ts)                                                            | Return minimal status data to Redis.                                              |
| Locate UI behavior            | [App routes](../../apps/web/src/app/app/)                                                                                                       | Follow the workspace context, API client, status polling and error states.        |

Start with the [grounded worker tests](../../apps/worker/test/grounded-answer.spec.ts) and [real-service scenarios](../../apps/worker/test/integration/grounded-rag-bullmq.spec.ts). The [synthetic end-to-end example](../../apps/worker/scripts/verify-live-grounded-rag-e2e.mjs) includes the exact graph and HTTP requests.

Generated Prisma files, distribution directories and dependency caches are build outputs. Edit schema, migrations and source files directly.
