# Juniper | A crossover test of synonym expansion

**Research objective** We tested whether adding one dictionary synonym improves retrieval on Bridge-40. This study is synthetic.

**Methodology** We used a randomized crossover. Half of the questions received the expanded query first. The other half started with the original query. We cleared the cache between runs.

**Experimental setting** Bridge-40 contains 40 questions, each with one relevant passage among 800 abstracts. We used the frozen dictionary MAPLE-17 and search build JNP-09.

**Evaluation metrics** Recall@5 is the share of questions with the relevant passage in the first five results. We also sampled peak memory per expanded query.

**Results** Recall@5 fell from 65% (26 hits) to 57.5% (23 hits). Median peak memory was 96 MiB.

**Disagreement** We conclude that synonym expansion reduces Recall@5 on Bridge-40. Losing three hits argues against enabling it by default.

**Incomparable findings** Peak memory measures storage in use. It cannot establish query latency.

**Limitations** The build changed tokenization and ranking together, so their separate effects remain unknown. The archive excludes multilingual questions.
