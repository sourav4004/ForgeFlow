import { z } from 'zod';
import { EntityIdSchema as id } from './api/api-pagination-contracts.js';
import { RagRetrievedChunkSchema } from './workflow/node-configs/rag-config.js';

const handle = z.string().regex(/^p-[a-f0-9]{24}$/);
const document = z.strictObject({ id, name: z.string().min(1).max(512) });
const pageNumber = z.int().positive().nullable();
const offset = z.int().nonnegative().nullable();
const hit = z.strictObject({
  handle,
  documentId: id,
  name: document.shape.name,
  excerpt: z.string().max(400),
  pageNumber,
  similarity: z.number().min(-1).max(1),
});
const list = z.strictObject({
  offset: z.int().min(0).max(4).default(0),
  limit: z.int().min(1).max(5).default(5),
});
const search = z.strictObject({
  query: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .refine((s) => !s.includes('\0')),
  documentIds: z
    .array(id)
    .min(1)
    .max(5)
    .refine((v) => new Set(v).size === v.length)
    .optional(),
  topK: z.int().min(1).max(5).default(5),
  corrective: z.boolean().default(false),
  topic: z.string().trim().min(1).max(100).optional(),
});
const read = z.strictObject({ handle });
const finish = z.strictObject({ sufficient: z.boolean() });

function declare<I extends z.ZodObject, O extends z.ZodType>(
  name: string,
  description: string,
  input: I,
  output: O,
  outputChars: number,
) {
  const schema = z.toJSONSchema(input, { io: 'input', target: 'draft-7' });
  delete schema.$schema;
  return {
    name,
    description,
    input,
    output,
    outputChars,
    authorization: 'owner-and-workspace-member' as const,
    declaration: { name, description, parametersJsonSchema: schema },
  };
}
export const agentTools = {
  document_list: declare(
    'document_list',
    'List selected ready documents by offset and limit.',
    list,
    z.strictObject({ documents: z.array(document).max(5), nextOffset: offset }),
    5000,
  ),
  workspace_search: declare(
    'workspace_search',
    'Search the selected papers. Optionally narrow to documentIds. Set topic to the evidence gap. Mark one reformulation of a previous search corrective.',
    search,
    z.strictObject({ passages: z.array(hit).max(5) }),
    9000,
  ),
  read_passage: declare(
    'read_passage',
    'Inspect a passage using a handle returned by workspace_search in this run.',
    read,
    z.strictObject({
      handle,
      documentId: id,
      name: document.shape.name,
      text: z.string().max(2000),
      pageNumber,
      startOffset: offset,
      endOffset: offset,
      contentHash: z.string().length(64),
      chunkId: id,
      chunkIndex: z.int().nonnegative(),
    }),
    6000,
  ),
  finish: declare(
    'finish',
    'Stop research. Set sufficient only when the supplied passages support the requested claims across the relevant papers.',
    finish,
    z.null(),
    0,
  ),
};
const callId = z.string().min(1).max(256).optional();
const action = z.discriminatedUnion('name', [
  z.strictObject({ name: z.literal('document_list'), args: list, id: callId }),
  z.strictObject({ name: z.literal('workspace_search'), args: search, id: callId }),
  z.strictObject({ name: z.literal('read_passage'), args: read, id: callId }),
  z.strictObject({ name: z.literal('finish'), args: finish, id: callId }),
]);
export type AgentAction = z.infer<typeof action>;
export const parseAgentAction = (value: unknown): AgentAction => action.parse(value);
export const AgentEvidenceSchema = z
  .array(
    z.strictObject({
      handle,
      chunk: RagRetrievedChunkSchema,
      query: search.shape.query,
      iteration: z.int().min(1).max(3),
      topic: z.string().max(100),
    }),
  )
  .max(5);
export type AgentEvidence = z.infer<typeof AgentEvidenceSchema>[number];
