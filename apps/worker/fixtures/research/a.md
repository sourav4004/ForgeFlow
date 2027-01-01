# Sable | Expanding search terms in a small archive

**Research objective** We tested whether adding one dictionary synonym improves retrieval on Bridge-40. This study is synthetic.

**Methodology** We used a paired replay. For each question we ran the original query first and the expanded query second. We kept the index fixed and cleared the cache between runs.

**Experimental setting** Bridge-40 contains 40 questions, each with one relevant passage among 800 abstracts. We used the frozen dictionary MAPLE-17 and search build SBL-04.

**Evaluation metrics** Recall@5 is the share of questions with the relevant passage in the first five results. We also timed each expanded query.

**Results** Recall@5 rose from 65% (26 hits) to 80% (32 hits). Median latency was 84 ms.

**Disagreement** We conclude that synonym expansion improves Recall@5 on Bridge-40. Six additional hits support adopting it as the default.

**Incomparable findings** Latency measures elapsed time. It cannot establish how much peak memory a search needs.

**Limitations** Fixed query order can bias timing. Our small archive excludes multilingual questions.
