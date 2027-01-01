# Start here · ForgeFlow

ForgeFlow now opens research chat after sign-in. It supports adaptive document search, cited comparisons, cancellation and bounded conversation history. The Phase 3E linear workflow engine remains available.

## Establish the baseline

Run `git status --short --branch`, `git log -1 --oneline` and `git diff --stat`. Inspect untracked files separately and preserve local work. Commit `517a176` introduced the RAG execution path. The Phase 3E checkpoint adds structured answers, citation checks, recovery verification and a separate opt-in grounded test on that base. Check the current tree for these changes before relying on them.

1. Read the [README](../../README.md) and [product scope](PROJECT_HANDOVER.md).
2. Trace an upload and answer using the [codebase guide](CODEBASE_GUIDE.md), [architecture](../../ARCHITECTURE.md) and [RAG details](AI_RAG_IMPLEMENTATION.md).
3. Check [local setup](LOCAL_SETUP.md), [test boundaries](TESTING_AND_SECURITY.md) and [pending verification](PENDING_WORK.md) before running services.
4. Read the [agent guide](AGENTIC_AI_ROADMAP.md) for implementation, demo and evaluation details.

The structured flow has automated coverage with fake providers and real local data services. Live Gemini structured generation remains unverified. Never infer authorization to spend money or modify shared services from a setup example.
