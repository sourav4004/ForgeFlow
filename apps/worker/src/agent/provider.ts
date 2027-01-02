export { GeminiAgentProvider, isUncertainAgentError, isAgentTimeout } from './gemini-agent.js';
export { DemoAgentProvider, DemoEmbeddingProvider } from './demo-provider.js';

export interface BaseInput {
  question: string;
  history: { role: string; content: string }[];
  documents: { id: string; name: string }[];
  comparison: boolean;
}

export interface Decision {
  name: string;
  args: Record<string, unknown>;
  id?: string | undefined;
}

export interface PlanInput extends BaseInput {
  session?: object;
  outputAllowance?: 384 | 768;
  observations: { decision: Decision; output: unknown }[];
  declarations: { name: string; description: string; parametersJsonSchema: unknown }[];
}

export interface FinalInput extends BaseInput {
  sources: {
    sourceId: string;
    documentId: string;
    name: string;
    text: string;
    pageNumber: number | null;
  }[];
}

export interface AgentProvider {
  readonly model: string;
  readonly mode: 'demo' | 'gemini';
  estimate(input: PlanInput | FinalInput): number;
  plan(
    input: PlanInput,
    signal: AbortSignal,
    deadline: Date,
    remainingTokens?: number,
  ): Promise<{ decision: Decision; tokens: number | null }>;
  final(
    input: FinalInput,
    signal: AbortSignal,
    deadline: Date,
    remainingTokens?: number,
  ): Promise<{ text: string; tokens: number | null }>;
}
