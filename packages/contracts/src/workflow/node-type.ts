import { z } from 'zod';

export const WorkflowNodeTypeSchema = z.enum([
  'INPUT',
  'TRANSFORM',
  'CONDITION',
  'RAG',
  'LLM',
  'MCP_TOOL',
  'APPROVAL',
  'OUTPUT',
]);

export type WorkflowNodeType = z.infer<typeof WorkflowNodeTypeSchema>;
