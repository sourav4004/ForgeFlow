export function rank(expected: string[], ranked: string[]) {
  if (!expected.length) return null;
  const top = ranked.slice(0, 5);
  const hits = expected.filter((id) => top.includes(id)).length;
  const first = ranked.findIndex((id) => expected.includes(id));
  return {
    recallAt5: hits / expected.length,
    precisionAt5: hits / 5,
    mrr: first < 0 ? 0 : 1 / (first + 1),
  };
}

export function meanRank(rows: ReturnType<typeof rank>[]) {
  const valid = rows.filter((row) => row !== null);
  const mean = (key: keyof (typeof valid)[number]) =>
    valid.reduce((sum, row) => sum + row[key], 0) / valid.length;
  return {
    answerable: valid.length,
    recallAt5: mean('recallAt5'),
    precisionAt5: mean('precisionAt5'),
    mrr: mean('mrr'),
  };
}

export function latency(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    meanMs: samples.reduce((a, b) => a + b, 0) / samples.length,
    p95Ms: sorted[Math.ceil(samples.length * 0.95) - 1],
  };
}

interface Label {
  expected: Record<string, string>;
  firstTool?: string;
}
interface Outcome {
  abstained: boolean;
  cited: (string | null)[];
  content: string;
  tools: string[];
}

export function score(label: Label, actual: Outcome) {
  const expected = Object.keys(label.expected);
  const valid = actual.cited.filter((id) => id !== null);
  const supported = expected.filter((id) => valid.includes(id)).length;
  const correct = actual.abstained === (expected.length === 0);
  const phrases = Object.values(label.expected).every((phrase) => actual.content.includes(phrase));
  return {
    expected: expected.length,
    supported,
    valid: valid.length,
    citations: actual.cited.length,
    relevant: valid.filter((id) => expected.includes(id)).length,
    correct,
    toolCorrect: label.firstTool ? actual.tools[0] === label.firstTool : null,
    completed:
      correct &&
      supported === expected.length &&
      phrases &&
      valid.length === actual.cited.length &&
      (!actual.abstained || !actual.cited.length),
  };
}

export function summarize(rows: ReturnType<typeof score>[]) {
  const sum = (key: 'supported' | 'expected' | 'valid' | 'citations' | 'relevant') =>
    rows.reduce((n, row) => n + row[key], 0);
  const labeled = rows.filter((row) => row.toolCorrect !== null);
  const missing = rows.filter((row) => !row.expected);
  return {
    questions: rows.length,
    citations: sum('citations'),
    verified: sum('valid'),
    citationValidity: sum('citations') ? sum('valid') / sum('citations') : null,
    citationRelevance: sum('citations') ? sum('relevant') / sum('citations') : null,
    evidenceCoverage: sum('expected') ? sum('supported') / sum('expected') : null,
    abstentionAccuracy: rows.filter((row) => row.correct).length / rows.length,
    missingQuestions: missing.length,
    correctAbstentions: missing.filter((row) => row.correct).length,
    completed: rows.filter((row) => row.completed).length,
    taskCompletionRate: rows.filter((row) => row.completed).length / rows.length,
    labeledFirstTools: labeled.length,
    toolSelectionAccuracy: labeled.length
      ? labeled.filter((row) => row.toolCorrect).length / labeled.length
      : null,
  };
}
