# Start here · ForgeFlow

ForgeFlow is a research and knowledge assistant in development. Phase 3E delivers document ingestion, workspace vector search and a fixed grounded-answer workflow. Phase 4 proposes an agent that chooses how to investigate a question. The visual editor remains a supported way to inspect earlier workflows.

## Establish the baseline

Run `git status --short --branch`, `git log -1 --oneline` and `git diff --stat`. Inspect untracked files separately and preserve local work. Commit `517a176` introduced the RAG execution path. The Phase 3E checkpoint adds structured answers, citation checks, recovery verification and a separate opt-in grounded test on that base. Check the current tree for these changes before relying on them.

1. Read the [README](../../README.md) and [product scope](PROJECT_HANDOVER.md).
2. Trace an upload and answer using the [codebase guide](CODEBASE_GUIDE.md), [architecture](../../ARCHITECTURE.md) and [RAG details](AI_RAG_IMPLEMENTATION.md).
3. Check [local setup](LOCAL_SETUP.md), [test boundaries](TESTING_AND_SECURITY.md) and [pending verification](PENDING_WORK.md) before running services.
4. Use the [Phase 4 proposal](AGENTIC_AI_ROADMAP.md) for future planning. Earlier canvas, DAG and orchestration expansion plans are historical.

The structured flow has automated coverage with fake providers and real local data services. Live Gemini structured generation remains unverified. Never infer authorization to spend money or modify shared services from a setup example.
