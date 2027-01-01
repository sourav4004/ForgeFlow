# Pending work

| Priority                     | Action                                                                                                 | Evidence required                                                                                       |
| ---------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| Checkpoint                   | Review the implementation and documentation separately, then check remote CI after publication.        | The exact pushed revision and workflow outcomes.                                                        |
| Optional provider validation | Obtain explicit approval for a bounded real Gemini grounded run.                                       | A sanitized result covering the unique fact, correct citation, abstention, empty workspace and cleanup. |
| Provider compatibility       | Run the [bounded agent check](AGENTIC_AI_ROADMAP.md#reproduce-evaluation) with separate authorization. | Inspect model decisions, both citations, answer support, cost and cleanup.                              |
| Later evaluation             | Establish labeled questions and reference passages before improving search.                            | Reproducible recall, support, abstention, latency and cost measurements.                                |

Gemini agent interoperability and grounded generation are **PENDING LIVE PROVIDER VERIFICATION**. The two-paper smoke test and [six-paper benchmark](AGENTIC_AI_ROADMAP.md#reproduce-evaluation) run offline. Semantic ranking with Gemini embeddings and actual answer quality remain open.
