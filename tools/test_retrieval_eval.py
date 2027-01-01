"""Run with python -m unittest discover -s tools -p test_retrieval_eval.py."""

import unittest

from retrieval_eval import evaluate


class RetrievalTests(unittest.TestCase):
    def test_macro_average_includes_misses(self):
        cases = [
            '{"relevant":["a","b"],"retrieved":["x","a","a"]}',
            '{"relevant":["z"],"retrieved":[]}',
        ]
        self.assertEqual(
            evaluate(cases, 3),
            {"k": 3, "queries": 2, "recall": 0.25, "mrr": 0.25, "hit_rate": 0.5},
        )

    def test_cutoff_is_inclusive(self):
        cases = ['{"relevant":["a","a"],"retrieved":["x","a"]}']
        self.assertEqual(evaluate(cases, 1)["hit_rate"], 0)
        self.assertEqual(evaluate(cases, 2)["recall"], 1)

    def test_bad_rows_report_original_line(self):
        for row in ("{", "null", "{}", '{"relevant":[],"retrieved":[]}',
                    '{"relevant":["a"],"retrieved":"a"}',
                    '{"relevant":[" "],"retrieved":[]}'):
            with self.subTest(row=row), self.assertRaisesRegex(ValueError, "line 2"):
                evaluate(["", row], 1)

    def test_invalid_inputs(self):
        with self.assertRaisesRegex(ValueError, "positive"):
            evaluate([], 0)
        with self.assertRaisesRegex(ValueError, "no queries"):
            evaluate([" "], 1)
