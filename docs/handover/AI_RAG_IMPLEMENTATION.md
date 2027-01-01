# Retrieval and grounded answers

The [research agent](AGENTIC_AI_ROADMAP.md#evidence-and-publication) uses the same scoped retrieval and grounded verifier with a per-run registry. It can issue multiple searches and requires all selected papers to be represented in a comparison. The fixed RAG workflow below remains available.

## Ingestion

The authenticated documents endpoint accepts PDF, UTF-8 text and Markdown. Default limits are 10 MiB and 200 PDF pages. The worker uses `unpdf` for text extraction and deterministic page-aware chunking with a default 2,000-character maximum and 200-character overlap. It persists content hashes, offsets, document identity, chunk index and available page metadata.

The default adapter uses `gemini-embedding-2` at 768 dimensions. It embeds each chunk separately and validates finite, nonzero vectors. Worker credentials stay server-side. A file with no usable text needs preprocessing outside this pipeline.

## Search and rendering

`DocumentRetrievalRepository` uses parameterized exact cosine distance in pgvector. Filter by workspace, ready document, embedding compatibility and any requested document constraints. The default top K is 5, with a maximum of 50. Distance, chunk index and chunk ID give a stable order for ties.

`RagNodeExecutor` embeds the query and renders complete context blocks with positional IDs such as `source-1`. The default character budget is 8,000 and the maximum is 32,000, including headers and separators. The resolved RAG prompt limit is 40,000 characters. Transient retrieval operations default to at most three attempts. SDK embedding retries are disabled to avoid multiplying attempts.

## Structured response

Use `grounded_rag_answer` on the retrieval profile in [architecture](../../ARCHITECTURE.md). The template must consume both the same question and the selected context. The model receives untrusted document text separately from trusted instructions. For example, a draft for a synthetic source might be

```json
{
  "status": "ANSWERED",
  "answer": "The release code is ORBIT-example.",
  "citations": [{ "sourceId": "source-1" }]
}
```

The worker enforces a 32,000-character raw model response limit, validates JSON locally and caps the answer at 16,000 characters. An answered draft needs at least one valid reference. Unknown IDs and extra fields fail validation. Duplicate citations collapse to verified entries with database-backed document and chunk identifiers, display name, page number and chunk index. `INSUFFICIENT_EVIDENCE` requires empty citations and produces no sources.

## Recovery

Before generation or reuse, check all included chunks, even uncited ones, against authoritative ready documents in the same workspace. Rebuild context and verify the transform prompt. Match the durable invocation and request fingerprint, revalidate the stored draft, compare the completed node output and recompute the final mapping. Empty retrieval has its own deterministic path with no generation record. Never automatically retry an uncertain model call.

This guarantees membership and provenance within the verified context. It does not measure semantic support, recall or answer quality. See [test coverage](TESTING_AND_SECURITY.md).
