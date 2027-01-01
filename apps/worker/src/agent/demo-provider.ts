import { createHash } from 'node:crypto';
import {
  agentTools,
  DOCUMENT_EMBEDDING_DIMENSIONS,
  GROUNDED_INSUFFICIENT_EVIDENCE_MESSAGE,
} from '@flowforge/contracts';
import type {
  EmbedDocumentChunkItem,
  EmbeddingProvider,
  EmbeddingProviderRequestOptions,
} from '../llm/gemini-embedding-provider.js';
import type { AgentProvider, BaseInput, Decision, FinalInput, PlanInput } from './provider.js';

function words(text: string): string[] {
  return (
    text
      .normalize('NFKC')
      .toLowerCase()
      .match(/[\p{L}\p{N}]+(?:[-@][\p{L}\p{N}]+)*/gu) ?? []
  );
}

// Local fixture embeddings are sparse lexical features in a separate vector space.
// Hashing whole terms preserves technical identifiers without a model or vocabulary.
export class DemoEmbeddingProvider implements EmbeddingProvider {
  readonly model = 'demo-lexical-v1';
  readonly dimensions = DOCUMENT_EMBEDDING_DIMENSIONS;

  private vector(text: string) {
    const result = Array<number>(this.dimensions).fill(0);
    const terms = new Set(words(text));
    if (!terms.size) terms.add('<empty>');
    for (const term of terms) {
      const index = createHash('sha256').update(term).digest().readUInt32LE(0) % result.length;
      result[index] = Math.max(result[index]!, /[-@]\d/.test(term) ? 3 : 1);
    }
    const length = Math.hypot(...result);
    return result.map((value) => value / length);
  }

  async embedDocumentChunks(
    chunks: readonly EmbedDocumentChunkItem[],
    options?: EmbeddingProviderRequestOptions,
  ) {
    options?.signal?.throwIfAborted();
    return chunks.map((chunk) => this.vector(chunk.content));
  }

  async embedQuery(query: string, options?: EmbeddingProviderRequestOptions) {
    options?.signal?.throwIfAborted();
    return this.vector(query);
  }
}

function questionFor({ question, history }: BaseInput) {
  if (!/^(?:and|how about|what about|in the other)\b/i.test(question)) return question;
  const previous = [...history].reverse().find((message) => message.role.toLowerCase() === 'user');
  return previous ? previous.content + ' ' + question : question;
}

const topics: Record<string, RegExp> = {
  'Research objective': /objectives?|purpose|research aim/i,
  Methodology: /method|design|crossover|paired|approach|procedure/i,
  'Experimental setting':
    /setting|identifier|build|dictionary|abstracts|how many questions|sample size/i,
  'Evaluation metrics': /metrics?|definition|measur/i,
  Results: /recall|latency|memory|results?|findings?|outcomes?|performance|hits?/i,
  Disagreement: /disagree|conflict|contradic|conclusion|recommend/i,
  'Incomparable findings': /incomparable|secondary|directly compar/i,
  Limitations: /limitations?|weakness|caveat|bias/i,
};

function sections(question: string, comparison: boolean) {
  const selected = new Set(Object.keys(topics).filter((label) => topics[label]!.test(question)));
  if (
    comparison &&
    ((selected.size === 0 && /compare|contrast|differ/i.test(question)) ||
      selected.has('Disagreement') ||
      selected.has('Methodology'))
  ) {
    for (const label of ['Methodology', 'Results', 'Disagreement', 'Incomparable findings'])
      selected.add(label);
  }
  if (selected.has('Incomparable findings')) selected.add('Results');
  if (!selected.size && /summar|main|overview/i.test(question)) {
    selected.add('Research objective');
    selected.add('Results');
    selected.add('Limitations');
  }
  return selected;
}

const stopWords = new Set(
  words(
    'the for was did how what from they does where which this that with and both papers paper research these study studies two report',
  ),
);
const terms = (question: string) =>
  words(question).filter((word) => word.length >= 3 && !stopWords.has(word));

function nextAction(input: PlanInput): Decision {
  const question = questionFor(input);
  const labels = sections(question, input.comparison);
  const docs = input.documents.map((doc) => doc.id);
  const passages = new Map<string, { documentId: string; excerpt: string }>();
  const read = new Set<string>();
  let searches = 0;
  let rewritten = false;
  let listed = false;
  for (const { decision, output } of input.observations) {
    if (decision.name === 'workspace_search') {
      searches++;
      rewritten ||= decision.args.corrective === true;
      for (const hit of agentTools.workspace_search.output.parse(output).passages)
        passages.set(hit.handle, hit);
    } else if (decision.name === 'read_passage') {
      read.add(agentTools.read_passage.output.parse(output).handle);
    } else if (decision.name === 'document_list') {
      listed = true;
    }
  }
  const missing = docs.filter((id) => ![...passages.values()].some((hit) => hit.documentId === id));
  const finish = (sufficient: boolean) => ({ name: 'finish', args: { sufficient } });
  if (!searches && !listed && input.comparison && /\b(papers|documents)\b/i.test(question)) {
    return { name: 'document_list', args: {} };
  }
  if (!searches || !passages.size || (input.comparison && missing.length)) {
    const corrective = searches > 0 && !passages.size;
    if (searches >= 3 || (corrective && rewritten)) return finish(false);
    const topic = [...labels].join(', ') || 'Relevant passages';
    const query = corrective ? topic + ' ' + terms(question).slice(0, 10).join(' ') : question;
    const documentIds = listed && !searches && missing.length === 2 ? missing.slice(0, 1) : missing;
    return {
      name: 'workspace_search',
      args: {
        query: query.trim().slice(0, 500),
        documentIds,
        corrective,
        topic: topic.slice(0, 100),
      },
    };
  }
  for (const [handle, hit] of passages) {
    if (read.has(handle)) continue;
    if (input.observations.length >= 6) break;
    if ([...labels].some((label) => !hit.excerpt.includes(label)) || hit.excerpt.length >= 200) {
      return { name: 'read_passage', args: { handle } };
    }
  }
  return finish(true);
}

function extract(text: string, question: string, labels: Set<string>) {
  const sections = text.split(/\r?\n\s*\r?\n/);
  const labelled = sections.filter((section) => section.startsWith('**'));
  if (labelled.length && labels.size) {
    return labelled.filter((section) => labels.has(section.match(/^\*\*([^*]+)\*\*/)?.[1] ?? ''));
  }
  const keywords = terms(question);
  return sections
    .filter((section) => {
      if (section.startsWith('#')) return false;
      const tokens = new Set(words(section));
      const matches = keywords.filter((word) => tokens.has(word));
      return matches.length > 0 && matches.length >= keywords.length / 2;
    })
    .slice(0, 2);
}

function draft(input: FinalInput) {
  const insufficient = {
    status: 'INSUFFICIENT_EVIDENCE',
    answer: GROUNDED_INSUFFICIENT_EVIDENCE_MESSAGE,
    citations: [],
  };
  const question = questionFor(input);
  const text = input.sources.map((source) => source.text).join('\n');
  const vocabulary = new Set(words(text));
  if (terms(question).some((term) => term.includes('-') && !vocabulary.has(term)))
    return insufficient;
  const labels = sections(question, input.comparison);
  const support = input.sources.flatMap((source) => {
    const passages = extract(source.text, question, labels);
    if (!passages.length) return [];
    const title = source.text.match(/^# ([^|\n]+)/)?.[1]?.trim() || source.name;
    return [{ ...source, title, passages }];
  });
  if (
    !support.length ||
    (input.comparison &&
      input.documents.some((doc) => !support.some((s) => s.documentId === doc.id)))
  )
    return insufficient;
  const topics = new Map<string, string[]>();
  for (const { title, passages, sourceId } of support) {
    for (const passage of passages) {
      const heading = passage.match(/^\*\*([^*]+)\*\*\s*/);
      const label = heading?.[1] && labels.has(heading[1]) ? heading[1] : 'Supporting passages';
      const content = passage.slice(heading?.[0].length ?? 0);
      const group = topics.get(label) ?? [];
      const extract = support.length === 1 ? content : '**' + title + '** — ' + content;
      // Only labels supplied by the evidence registry may become clickable citations.
      group.push(
        extract.replace(/\[source-(\d+)\]/gi, '(quoted source $1)') + ' [' + sourceId + ']',
      );
      topics.set(label, group);
    }
  }
  const answer = [...topics]
    .map(([label, group]) => '**' + label + '**\n\n' + group.join('\n\n'))
    .join('\n\n');
  return { status: 'ANSWERED', answer, citations: support.map(({ sourceId }) => ({ sourceId })) };
}

// Transparent extractive demo. No SDK, API key, external model or fabricated usage.
export class DemoAgentProvider implements AgentProvider {
  readonly model = 'demo-agent-v1';
  readonly mode = 'demo';

  estimate(input: PlanInput | FinalInput) {
    return (
      Math.ceil(Buffer.byteLength(JSON.stringify(input)) / 4) + ('sources' in input ? 1024 : 128)
    );
  }

  async plan(input: PlanInput, signal: AbortSignal) {
    signal.throwIfAborted();
    return { decision: nextAction(input), tokens: null };
  }

  async final(input: FinalInput, signal: AbortSignal) {
    signal.throwIfAborted();
    return { text: JSON.stringify(draft(input)), tokens: null };
  }
}
