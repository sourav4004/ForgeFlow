# Phase 4 proposal · Autonomous agent MVP

**Status** — Proposed. No agent runtime, agent schema or conversational interface is included in Phase 3E.

## Demonstration

> Compare these two research papers, identify their methodological differences, explain where they disagree and cite the relevant passages.

The user selects two ready papers in one workspace. The assistant chooses what to read, whether to search again and when enough evidence exists. Display a comparison with links to passages from both papers. Distinguish a difference in study design from a genuine contradiction. If the papers measure different outcomes or the evidence is incomplete, say so explicitly.

## Smallest practical architecture

Add an `agent` module to the existing TypeScript worker. Use a custom bounded loop because the initial tool set is small, read-only and requires explicit budgets, recovery rules and tenant checks. A graph framework would add a second state and persistence model. Revisit one only if branching, resumable subagents or human approval become demonstrated requirements.

Use the existing NestJS workspace guards, PostgreSQL, outbox, BullMQ delivery, worker leases, Gemini client and shared Zod contracts. Keep the agent outside the linear workflow interpreter. Avoid a separate model service, queue infrastructure or vector database.

## Contracts and tools

Define a discriminated tool registry in `packages/contracts` with name, description, strict Zod arguments, result schema and a Gemini function declaration. Register typed handlers in `apps/worker/src/agent`. Bind actor, workspace, selected document IDs, deadline and cancellation signal on the server. Never accept tenant identity from model arguments. Authorize each call and bound serialized output.

| Tool               | Validated arguments                                               | Handler and result                                                                                                                                         |
| ------------------ | ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `document_list`    | Optional cursor and bounded limit                                 | List ready documents visible within the selection. Return IDs and display names only.                                                                      |
| `workspace_search` | Nonempty query, optional selected document IDs, top K capped at 5 | Reuse query embedding and filtered cosine retrieval. Reject an out-of-scope ID. Return ranked passage handles, short excerpts and provenance.              |
| `read_passage`     | A run-issued passage handle                                       | Resolve the handle to a previously returned chunk, recheck workspace, selection and ready state, then return bounded text, page, offsets and content hash. |

Use the approved SDK with explicit function declarations and manual dispatch. Validate its function-call and function-result envelopes with fixtures before connecting a live provider. Reject unknown tools, malformed arguments and parallel calls. Send a single sanitized tool result per turn. Treat document text as untrusted data, with no authority to change instructions, tools or budgets.

## Decision loop

1. Admit one question with selected document IDs and an idempotency key. Pin the actor, selection, prompt version, model and limits. Acquire a lease and start a deadline.
2. Offer the allowed tools and a structured finish decision to Gemini. The model may choose any useful first action. Record a typed action summary. Never persist hidden reasoning.
3. Validate scope and remaining budget before each provider or tool call. Fingerprint the tool name and normalized arguments, including sorted document IDs. Stop repeated actions. A search counts against both action and retrieval budgets.
4. Accumulate evidence by document ID, chunk ID and content hash. Merge duplicate hits, retain provenance and track coverage by paper and topic. Use bounded excerpts during planning and full verified passages for the final answer.
5. Assess sufficiency after each result. Require supporting passages for each paper's methods and for both sides of any asserted disagreement. If evidence is thin, allow one targeted reformulation for the missing concept. Charge its search against the same three attempts. A rewrite never expands scope.
6. On a finish decision or exhausted search budget, verify evidence again. If sufficient, assign stable `source-N` labels and request a structured comparison. Require each comparison row to reference valid handles from both papers. Reuse the Phase 3E membership and metadata checks with an adapter for the accumulated evidence. Otherwise report missing coverage or return insufficient evidence. No citations may come from omitted passages.

Example trajectory for a fixture might be listing the papers, searching methods, reading a passage, searching outcomes and refining a missing metric. The model chooses the sequence. Test multiple valid trajectories.

## Persistence and delivery

| Entity         | Proposed minimum                                                                                                                         | Decision                                                                                                                                            |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Conversation` | Workspace, owner, title and timestamps                                                                                                   | A thin thread for the UI. Defer summaries and long-term memory.                                                                                     |
| `Message`      | Conversation, role, bounded text, optional verified citations and timestamp                                                              | Persist user question and final assistant response. Keep tool traffic out of chat.                                                                  |
| `AgentRun`     | Conversation, input message, workspace, actor, selection, idempotency key, status, lease, deadline, counters, model and result reference | One durable request. Enforce one active owner and uniqueness for workspace, actor and idempotency key.                                              |
| `AgentStep`    | Run, ordinal, kind, sanitized summary, normalized action hash, provider state, usage, duration and evidence references                   | Unique run and ordinal. Store bounded internal results separately from the public timeline fields. Reconstruct evidence from references and hashes. |

Use four small tables in one migration. Reuse the existing invocation state pattern on `AgentStep` because `LlmInvocation` is tied to workflow nodes. Persist request start before external dispatch, then store the response before applying it. Resume a stored result without a new call. An uncertain request becomes `OUTCOME_UNKNOWN` and requires explicit user action. Completion writes the assistant message and terminal run state atomically. Keep queue results to identifiers and status.

Under the workspace API, accept `POST /agent-runs` with question, document IDs and optional conversation ID. Return 202 and the run ID. Add `GET /agent-runs/:id` with ordered step summaries and final message, plus `POST /agent-runs/:id/cancel`. Verify actor and workspace access on every operation. Use bounded polling for the first UI. Show the current tool, elapsed time, result count, stop reason, cancel control and clickable source excerpts. Never expose raw prompts or private provider payloads.

## Budgets and cancellation

- Start with six tool actions, three searches and one corrective rewrite. Cap planning turns independently at seven and allow at most one final generation. Account for embeddings separately.
- Start with a configurable 90-second wall-clock limit and 16,000 total model tokens per run. Reserve a final answer allowance before planning. Bound context and output, conservatively check prospective usage, reconcile reported usage and stop when the remaining allowance cannot cover another request. These are proposed defaults to calibrate.
- Check cancellation, lease, elapsed time and counters before dispatch and before publishing results. Propagate abort signals and ignore late results. Cancellation cannot promise that a remote provider stopped billing. Never automatically replay uncertain calls.

## Implementation order and acceptance

1. Create two synthetic papers with labeled methodology and outcome passages plus a foreign workspace decoy. Define tool contracts and test tenant-scoped handlers.
2. Add the four records, idempotent API admission and a worker job. Drive the loop with scripted Gemini function calls and real disposable PostgreSQL and BullMQ. Prove two different action sequences reach the same evidence.
3. Connect dynamic Gemini function calling behind the existing worker boundary. Verify structured final answers and provenance. Keep real-provider smoke tests separately authorized and capped.
4. Deliver a minimal conversation screen with paper selection, timeline, cancellation and passage inspection. Run the full comparison from the UI.

Require tests for missing evidence, conflicting and incomparable results, duplicate passages, invalid tools, cross-workspace attempts, prompt injection, repeated actions, every budget, cancellation, duplicate delivery, stored-response recovery and uncertain calls. The demo passes when both methods are supported, any disagreement has evidence on both sides, all citations resolve and the timeline matches persisted actions. Record recall against labeled passages, citation validity, human-reviewed claim support, abstention accuracy, latency, tokens and cost. Report observed values only after running the evaluation.
