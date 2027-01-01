import { z } from 'zod';
import { EntityIdSchema, type PaginatedResponseDto } from './api/api-pagination-contracts.js';
import { GroundedCitationSchema } from './workflow/node-configs/grounded-answer.js';
import { containsControlCharacters } from './common/string-guards.js';

export const AgentLimitsSchema = z.strictObject({
  actions: z.int().min(0).max(6),
  searches: z.int().min(0).max(3),
  rewrites: z.int().min(0).max(1),
  turns: z.int().min(1).max(7),
  generations: z.int().min(0).max(1),
  seconds: z.int().min(1).max(90),
  tokens: z.int().min(1).max(16000),
});
export type AgentLimits = z.infer<typeof AgentLimitsSchema>;

type Environment = Readonly<Record<string, string | undefined>>;

export function readAgentLimits(env: Environment): AgentLimits {
  const limits: AgentLimits = {
    actions: 6,
    searches: 3,
    rewrites: 1,
    turns: 7,
    generations: 1,
    seconds: 90,
    tokens: 16000,
  };
  for (const key of Object.keys(limits) as (keyof AgentLimits)[]) {
    const name = 'FLOWFORGE_AGENT_MAX_' + key.toUpperCase();
    const value = env[name];
    if (value === undefined) continue;
    if (!/^\d+$/.test(value) || !AgentLimitsSchema.shape[key].safeParse(Number(value)).success) {
      throw new Error('Invalid ' + name);
    }
    limits[key] = Number(value);
  }
  return limits;
}

export const AgentModeSchema = z.enum(['demo', 'gemini']);
export type AgentMode = z.infer<typeof AgentModeSchema>;
export function readAgentMode(env: Environment): AgentMode {
  const mode = env.FLOWFORGE_AGENT_MODE ?? 'gemini';
  if (mode === 'gemini' || (mode === 'demo' && env.NODE_ENV !== 'production')) return mode;
  throw new Error('Invalid FLOWFORGE_AGENT_MODE');
}

// PostgreSQL text cannot store NUL or isolated UTF-16 surrogates.
const text = z
  .string()
  .trim()
  .min(1)
  .refine((value) => !/\p{Surrogate}/u.test(value));
export const CreateConversationRequestSchema = z.strictObject({
  title: text.max(120).refine((value) => !containsControlCharacters(value)),
});
export type CreateConversationRequestDto = z.infer<typeof CreateConversationRequestSchema>;
export const CreateAgentRunRequestSchema = z.strictObject({
  conversationId: EntityIdSchema.optional(),
  question: text
    .max(2000)
    .refine((value) => !containsControlCharacters(value.replace(/[\r\n\t]/g, ''))),
  documentIds: z
    .array(EntityIdSchema)
    .min(1)
    .max(5)
    .refine((ids) => new Set(ids).size === ids.length),
});
export type CreateAgentRunRequestDto = z.infer<typeof CreateAgentRunRequestSchema>;

export const AgentCitationSchema = GroundedCitationSchema.extend({
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
});
export type AgentCitationDto = z.infer<typeof AgentCitationSchema>;
export interface AgentPassageDto extends AgentCitationDto {
  readonly content: string;
  readonly startOffset: number | null;
  readonly endOffset: number | null;
}
export const AgentRunStatusSchema = z.enum([
  'PENDING',
  'RUNNING',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
  'OUTCOME_UNKNOWN',
]);
export type AgentRunStatus = z.infer<typeof AgentRunStatusSchema>;
export interface AgentRunDto {
  readonly id: string;
  readonly conversationId: string;
  readonly status: AgentRunStatus;
  readonly documentIds: readonly string[];
  readonly createdAt: string;
  readonly completedAt: string | null;
  readonly stopReason: string | null;
  readonly mode: AgentMode;
}
export interface AgentMessageDto {
  readonly id: string;
  readonly role: 'USER' | 'ASSISTANT';
  readonly content: string;
  readonly citations: readonly AgentCitationDto[];
  readonly runId: string | null;
  readonly createdAt: string;
}
export interface ConversationDto {
  readonly id: string;
  readonly title: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}
export interface ConversationListDto extends PaginatedResponseDto<ConversationDto> {
  readonly mode: AgentMode;
}
export interface ConversationDetailDto {
  readonly conversation: ConversationDto;
  readonly messages: readonly AgentMessageDto[];
  readonly latestRun: AgentRunDto | null;
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
}
export interface AgentStepDto {
  readonly id: string;
  readonly ordinal: number;
  readonly kind: 'PLAN' | 'TOOL' | 'FINAL';
  readonly status: 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
  readonly toolName: string | null;
  readonly summary: string;
  readonly resultCount: number | null;
  readonly durationMs: number | null;
  readonly createdAt: string;
}
export type AgentStepListDto = PaginatedResponseDto<AgentStepDto>;
