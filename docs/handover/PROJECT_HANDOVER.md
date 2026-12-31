# Product handover

## Who it serves

A researcher or engineering student has a private collection of papers. They want to ask a question, see which passages support the answer and learn when the collection is insufficient.

## Current demonstration

Upload a text-based PDF or Markdown document in the workspace console. Follow its ingestion status. A developer can publish the supported retrieval graph through the API, supply a question and inspect the structured answer and provenance in the execution output. For a repeatable offline demonstration use the [fake-provider check](TESTING_AND_SECURITY.md) with disposable services.

The current path executes a fixed series of nodes. The key engineering property is that a generated citation must resolve to an actual passage included in the run, even after recovery. A human still needs to assess whether the passage supports the claim.

## Product direction

The next demonstration should compare two papers from one question. The agent will choose read-only tools, gather evidence, decide when to stop and show the work in a concise timeline. The [development plan](../../DEVELOPMENT_PLAN.md) defines scope and the [proposal](AGENTIC_AI_ROADMAP.md) defines acceptance. Avoid extending the general-purpose workflow editor to deliver this interaction.
