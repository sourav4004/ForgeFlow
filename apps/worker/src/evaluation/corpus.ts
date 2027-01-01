interface Paper {
  name: string;
  foreign?: boolean;
  sections: string[];
}
const headings = [
  'Methodology',
  'Experimental setting',
  'Results',
  'Disagreement',
  'Limitations',
  'Archive',
];
export function markdown(doc: Paper) {
  return doc.sections
    .map(
      (body, index) =>
        '# ' + doc.name + ' | ' + headings[index] + '\n\n**' + headings[index] + '** ' + body,
    )
    .join('\n\n');
}

export const documents: Paper[] = [
  {
    name: 'Alder',
    sections: [
      'In a randomized crossover, curators searched the same records with and without synonym expansion. Order was balanced by shift.',
      'Build IDX-417 indexed 8200 coastal abstracts with dictionary Kelp-8 and a fixed shortlist of five.',
      'Synonym expansion raised recall@5 from 71.4% to 76.2%. Median latency rose to 182 ms.',
      'We recommend synonym expansion for coastal searches. Alternate species names recovered relevant records.',
      'A limitation is the exclusion of abbreviated queries from the coastal sample.',
      'Archive volunteers logged 182 hours digitizing specimen cards. A storage audit recovered five missing folders.',
    ],
  },
  {
    name: 'Birch',
    sections: [
      'A paired replay compared synonym expansion against literal matching on archived coastal searches. Reviewers masked system identity.',
      'Build IDX-471 indexed 8200 coastal abstracts using Kelp-8 with a shortlist of five.',
      'Synonym expansion lowered recall@5 from 71.4% to 70.2%. Median latency was 183 ms.',
      'We reject synonym expansion for coastal searches. Ambiguous common names displaced relevant records.',
      'The replay could not capture adaptive user behavior after a poor first search.',
      'Common names were printed in an archive booklet containing 183 illustrated entries.',
    ],
  },
  {
    name: 'Cedar',
    sections: [
      'A cluster randomized trial assigned libraries to use or omit a reranker for patent searches.',
      'Ranker RER-09 served 48 libraries using the PatentWest collection and a five-item shortlist.',
      'Reranking increased precision@5 from 70.2% to 76.1%. Median latency reached 181 ms.',
      'We recommend reranking patent searches. A precision gain outweighed the delay for librarians.',
      'The trial omitted small libraries with fewer than three staff members.',
      'The library archive holds 48 patent ledgers donated by a regional museum.',
    ],
  },
  {
    name: 'Dune',
    sections: [
      'An interrupted time series tracked patent searches before and after reranker activation across twelve weekly intervals.',
      'Ranker RER-90 processed PatentWest searches at 46 libraries with a shortlist of five.',
      'Reranking reduced precision@5 from 70.2% to 69.8%. Median latency reached 218 ms.',
      'We oppose reranking patent searches. Older filings lost visibility without offsetting precision gains.',
      'A catalog migration coincided with activation, confounding the time series.',
      'Migration logs tracked 218 storage crates containing older patent filings.',
    ],
  },
  {
    name: 'Elm',
    sections: [
      'A factorial simulation varied cache capacity and query repetition independently for satellite image retrieval.',
      'Cache build CACHE-12 served 4600 satellite requests with a 64 MB memory ceiling.',
      'Caching cut p95 latency from 218 ms to 182 ms. The cache hit rate reached 76.2%.',
      'We recommend caching repeated satellite queries to reduce tail latency.',
      'The simulator ignored outages and assumed uniform network delay.',
      'Satellite operators archived 64 navigation charts for the next expedition.',
    ],
  },
  {
    name: 'Fir',
    sections: [
      'A shadow deployment mirrored satellite traffic to cached and uncached services without changing the public endpoint.',
      'Cache build CACHE-21 observed 4650 satellite requests under a 64 MB memory ceiling.',
      'Caching increased p95 latency from 218 ms to 281 ms. The cache hit rate reached 76.1%.',
      'We advise against caching repeated satellite queries. Lock contention dominated tail latency.',
      'Traffic was sampled only during daylight hours and excluded overnight maintenance.',
      'The maintenance archive lists 281 replacement parts for the satellite tracking station.',
    ],
  },
  {
    name: 'Foreign',
    foreign: true,
    sections: [
      'Alder energy consumption was 900 joules under confidential benchmark POWER-77.',
      'Birch replication build IDX-999 reported the unlisted grant number GRANT-61.',
      'Alder synonym expansion raised recall@5 to 99.9%. Cedar median latency was 9 ms.',
    ],
  },
];

interface Question {
  id: string;
  category: string;
  scope: string[];
  question: string;
  expected: Record<string, string>;
  firstTool?: 'workspace_search' | 'document_list';
  rewrite?: string;
  followUp?: string;
}
export const questions: Question[] = [];

// Gold passage keys use the paper title and zero-based Markdown section.
// Phrases are literal anchors for extractive completion, never supplied to the agent.
function ask(
  id: string,
  category: string,
  scope: string,
  question: string,
  expected: Question['expected'],
  extra: Pick<Question, 'followUp' | 'rewrite' | 'firstTool'> = {},
) {
  questions.push({
    id,
    category,
    scope: scope.split(' '),
    question,
    expected,
    firstTool: 'workspace_search',
    ...extra,
  });
}
ask('f1', 'factual', 'Alder', 'Which experimental design balanced shift order in Alder?', {
  'Alder.0': 'randomized crossover',
});
ask('f2', 'factual', 'Birch', 'How did the Birch methodology hide system identity?', {
  'Birch.0': 'masked system identity',
});
ask('f3', 'factual', 'Cedar', 'What was randomized in the Cedar trial design?', {
  'Cedar.0': 'assigned libraries',
});
ask('f4', 'factual', 'Dune', 'How long was the Dune time series observation period?', {
  'Dune.0': 'twelve weekly intervals',
});
ask('f5', 'factual', 'Elm', 'Which factors varied independently in the Elm design?', {
  'Elm.0': 'cache capacity and query repetition',
});
ask('f6', 'factual', 'Fir', 'Which method allowed Fir to preserve the public endpoint?', {
  'Fir.0': 'shadow deployment',
});
ask('t1', 'identifier', 'Alder', 'Which build indexed coastal abstracts with Kelp-8 in Alder?', {
  'Alder.1': 'IDX-417',
});
ask('t2', 'identifier', 'Birch', 'What dictionary did Birch pair with IDX-471?', {
  'Birch.1': 'Kelp-8',
});
ask('t3', 'identifier', 'Cedar', 'Which collection was used in the RER-09 experimental setting?', {
  'Cedar.1': 'PatentWest',
});
ask('t4', 'identifier', 'Dune', 'Identify the Dune ranker build for PatentWest.', {
  'Dune.1': 'RER-90',
});
ask('t5', 'identifier', 'Elm', 'What sample size did CACHE-12 serve?', {
  'Elm.1': '4600 satellite requests',
});
ask('t6', 'identifier', 'Fir', 'Which cache identifier did Fir test?', { 'Fir.1': 'CACHE-21' });
ask('n1', 'numerical', 'Alder', 'What was recall@5 after synonym expansion in Alder?', {
  'Alder.2': '76.2%',
});
ask('n2', 'numerical', 'Birch', 'What was the baseline recall@5 in Birch?', { 'Birch.2': '71.4%' });
ask('n3', 'numerical', 'Cedar', 'Report Cedar precision@5 before and after reranking.', {
  'Cedar.2': '70.2% to 76.1%',
});
ask('n4', 'numerical', 'Dune', 'What was Dune median latency after reranking?', {
  'Dune.2': '218 ms',
});
ask('n5', 'numerical', 'Elm', 'What was the Elm cache hit rate?', { 'Elm.2': '76.2%' });
ask('n6', 'numerical', 'Fir', 'What p95 latency did Fir observe with caching?', {
  'Fir.2': '281 ms',
});
ask('p1', 'comparison', 'Alder Birch', 'Compare median latency in Alder and Birch.', {
  'Alder.2': '182 ms',
  'Birch.2': '183 ms',
});
ask('p2', 'comparison', 'Cedar Dune', 'Contrast the sample size in Cedar and Dune.', {
  'Cedar.1': '48 libraries',
  'Dune.1': '46 libraries',
});
ask(
  'p3',
  'comparison',
  'Elm Fir',
  'Compare the experimental methods of the Elm and Fir papers.',
  { 'Elm.0': 'factorial simulation', 'Fir.0': 'shadow deployment' },
  { firstTool: 'document_list' },
);
ask(
  'p4',
  'comparison',
  'Alder Cedar Elm',
  'Which metrics produced the reported results around 76 percent in Alder, Cedar and Elm?',
  { 'Alder.2': 'recall@5', 'Cedar.2': 'precision@5', 'Elm.2': 'cache hit rate' },
);
ask(
  'd1',
  'conflict',
  'Alder Birch',
  'Why do the Alder and Birch papers disagree on synonym expansion?',
  { 'Alder.3': 'Alternate species names', 'Birch.3': 'Ambiguous common names' },
  { firstTool: 'document_list' },
);
ask(
  'd2',
  'conflict',
  'Cedar Dune',
  'How do Cedar and Dune recommendations for reranking patent searches conflict?',
  { 'Cedar.3': 'recommend reranking', 'Dune.3': 'oppose reranking' },
);
ask(
  'd3',
  'conflict',
  'Elm Fir',
  'Explain the conflict over caching repeated satellite queries in the Elm and Fir papers.',
  { 'Elm.3': 'reduce tail latency', 'Fir.3': 'Lock contention' },
  { firstTool: 'document_list' },
);
ask('m1', 'multi-step', 'Alder', 'Identify the Alder build and trace its recall@5 change.', {
  'Alder.1': 'IDX-417',
  'Alder.2': '71.4% to 76.2%',
});
ask(
  'm2',
  'multi-step',
  'Dune',
  'Link the Dune time series method to a limitation and the observed precision results.',
  { 'Dune.0': 'interrupted time series', 'Dune.4': 'catalog migration', 'Dune.2': '69.8%' },
);
ask(
  'm3',
  'multi-step',
  'Fir',
  'Find the Fir cache identifier and relate latency results to the recommendation.',
  { 'Fir.1': 'CACHE-21', 'Fir.2': '281 ms', 'Fir.3': 'Lock contention' },
);
ask(
  'm4',
  'multi-step',
  'Elm Fir',
  'Compare the two papers on cache build identifiers and p95 latency results.',
  { 'Elm.1': 'CACHE-12', 'Fir.1': 'CACHE-21', 'Elm.2': '182 ms', 'Fir.2': '281 ms' },
  { firstTool: 'document_list' },
);
ask(
  'r1',
  'reformulation',
  'Birch',
  'What went wrong when broadening nautical lookups?',
  { 'Birch.3': 'Ambiguous common names' },
  { rewrite: 'Birch synonym expansion coastal searches disagreement' },
);
ask(
  'r2',
  'reformulation',
  'Elm',
  'Which environmental flaws were overlooked by the emulator?',
  { 'Elm.4': 'ignored outages' },
  { rewrite: 'Elm simulator limitations network' },
);
ask(
  'r3',
  'reformulation',
  'Cedar',
  'Which institutions were left out of the experiment?',
  { 'Cedar.4': 'small libraries' },
  { rewrite: 'Cedar trial limitations library size' },
);
ask(
  'r4',
  'reformulation',
  'Fir',
  'When were the mirrored visits collected?',
  { 'Fir.4': 'daylight hours' },
  { rewrite: 'Fir traffic sampling hours limitations' },
);
ask('u1', 'missing', 'Alder', 'What was Alder energy consumption under POWER-77?', {});
ask('u2', 'missing', 'Birch', 'Which grant number funded Birch replication build IDX-999?', {});
ask('u3', 'missing', 'Cedar', 'What was the confidence interval for Cedar precision results?', {});
ask('u4', 'missing', 'Dune', 'How much did Dune spend on staff training in euros?', {});
ask('u5', 'missing', 'Elm Fir', 'Compare the carbon footprint in kilograms for Elm and Fir.', {});
ask(
  'h1',
  'follow-up',
  'Birch',
  'And what about adaptive behavior as a limitation?',
  { 'Birch.4': 'adaptive user behavior' },
  { followUp: 'f2' },
);
ask(
  'h2',
  'follow-up',
  'Cedar',
  'And what was its median latency?',
  { 'Cedar.2': '181 ms' },
  { followUp: 't3' },
);
ask('h3', 'follow-up', 'Fir', 'What about the hit rate?', { 'Fir.2': '76.1%' }, { followUp: 'n6' });
ask(
  'h4',
  'follow-up',
  'Alder Birch',
  'And which build identifiers were used?',
  { 'Alder.1': 'IDX-417', 'Birch.1': 'IDX-471' },
  { followUp: 'p1' },
);
ask('c1', 'citation', 'Alder', 'Cite the limitation about abbreviated queries in Alder.', {
  'Alder.4': 'abbreviated queries',
});
ask('c2', 'citation', 'Dune', 'Cite the Dune latency result rather than the crate count.', {
  'Dune.2': '218 ms',
});
ask(
  'c3',
  'citation',
  'Elm Fir',
  'Cite both papers for their conflicting p95 latency results.',
  { 'Elm.2': '182 ms', 'Fir.2': '281 ms' },
  { firstTool: 'document_list' },
);
ask('c4', 'citation', 'Cedar', 'Cite the experimental setting for library sample size in Cedar.', {
  'Cedar.1': '48 libraries',
});
