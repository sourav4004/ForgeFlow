import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import type { WorkflowGraph } from '@flowforge/contracts';
import {
  createPrismaClient,
  ExecutionEventRepository,
  ExecutionRepository,
  NodeExecutionRepository,
  WorkflowPublicationRepository,
  WorkflowRepository,
  WorkspaceRole,
} from '@flowforge/database';
import { DeterministicWorkflowRunner } from '../runtime/deterministic-workflow-runner.js';
import {
  assertDemoDatabaseUrl,
  getDemoDatabaseUrl,
  verifyDemoDatabaseIdentity,
} from './demo-safety.js';

export const DEMO_WORKSPACE_SLUG_PREFIX = 'phase3a-demo-';
export const DEMO_USER_EMAIL_DOMAIN = '@demo.flowforge.local';

export function buildDemoSampleWorkflowGraph(): WorkflowGraph {
  return {
    nodes: [
      {
        id: 'input-1',
        type: 'INPUT',
        position: { x: 0, y: 0 },
        config: {
          fields: [
            { name: 'repository', type: 'string', required: true },
            { name: 'changedFiles', type: 'number', required: true },
            { name: 'divisor', type: 'number', required: false, defaultValue: 2 },
            { name: 'metadata', type: 'json', required: false },
          ],
        },
      },
      {
        id: 'tx-score',
        type: 'TRANSFORM',
        position: { x: 240, y: 0 },
        config: {
          rules: [
            {
              operation: 'math_op',
              targetKey: 'weightedFiles',
              operator: 'multiply',
              left: {
                type: 'reference',
                reference: { source: 'input', field: 'changedFiles', path: [] },
              },
              right: { type: 'literal', value: 3 },
            },
            {
              operation: 'math_op',
              targetKey: 'riskRatio',
              operator: 'divide',
              left: {
                type: 'reference',
                reference: { source: 'input', field: 'changedFiles', path: [] },
              },
              right: {
                type: 'reference',
                reference: { source: 'input', field: 'divisor', path: [] },
              },
            },
            {
              operation: 'template_string',
              targetKey: 'summaryText',
              segments: [
                { type: 'text', text: '[FlowForge Demo] PR review for ' },
                {
                  type: 'reference',
                  reference: { source: 'input', field: 'repository', path: [] },
                },
                { type: 'text', text: ' (' },
                {
                  type: 'reference',
                  reference: { source: 'input', field: 'changedFiles', path: [] },
                },
                { type: 'text', text: ' files)' },
              ],
            },
            {
              operation: 'json_pick',
              targetKey: 'author',
              source: { source: 'input', field: 'metadata', path: ['author'] },
              fallbackValue: 'unknown-author',
            },
            {
              operation: 'json_set',
              targetKey: 'pipelineStage',
              value: { type: 'literal', value: 'phase-3a-deterministic-demo' },
            },
          ],
        },
      },
      {
        id: 'output-1',
        type: 'OUTPUT',
        position: { x: 480, y: 0 },
        config: {
          payloadMapping: {
            repository: {
              type: 'reference',
              reference: { source: 'input', field: 'repository', path: [] },
            },
            weightedFiles: {
              type: 'reference',
              reference: { source: 'node_output', nodeId: 'tx-score', path: ['weightedFiles'] },
            },
            riskRatio: {
              type: 'reference',
              reference: { source: 'node_output', nodeId: 'tx-score', path: ['riskRatio'] },
            },
            summaryText: {
              type: 'reference',
              reference: { source: 'node_output', nodeId: 'tx-score', path: ['summaryText'] },
            },
            author: {
              type: 'reference',
              reference: { source: 'node_output', nodeId: 'tx-score', path: ['author'] },
            },
            pipelineStage: {
              type: 'reference',
              reference: { source: 'node_output', nodeId: 'tx-score', path: ['pipelineStage'] },
            },
          },
        },
      },
    ],
    edges: [
      { id: 'edge-1', source: 'input-1', target: 'tx-score' },
      { id: 'edge-2', source: 'tx-score', target: 'output-1' },
    ],
  };
}

export async function runPhase3ADemo(): Promise<void> {
  const demoUrl = getDemoDatabaseUrl();
  const parsedTarget = assertDemoDatabaseUrl(demoUrl);
  const prisma = createPrismaClient({ connectionString: demoUrl });

  try {
    const identity = await verifyDemoDatabaseIdentity(prisma);
    const runSuffix = randomUUID().slice(0, 8);

    const ownerUser = await prisma.user.create({
      data: {
        email: `demo-owner-${runSuffix}${DEMO_USER_EMAIL_DOMAIN}`,
        name: `FlowForge Demo Owner (${runSuffix})`,
      },
      select: { id: true, email: true },
    });

    const workspace = await prisma.workspace.create({
      data: {
        name: `FlowForge Phase 3A Demo (${runSuffix})`,
        slug: `${DEMO_WORKSPACE_SLUG_PREFIX}${runSuffix}`,
        members: {
          create: {
            userId: ownerUser.id,
            role: WorkspaceRole.OWNER,
          },
        },
      },
      select: { id: true, slug: true },
    });

    const actor = { actorUserId: ownerUser.id, workspaceId: workspace.id };
    const workflowRepo = new WorkflowRepository(prisma);
    const pubRepo = new WorkflowPublicationRepository(prisma);
    const executionRepo = new ExecutionRepository(prisma);
    const nodeRepo = new NodeExecutionRepository(prisma);
    const eventRepo = new ExecutionEventRepository(prisma);
    const runner = new DeterministicWorkflowRunner({
      prisma,
      workerId: `demo-worker-${runSuffix}`,
    });

    const createdWorkflow = await workflowRepo.createWorkflowDraft(actor, {
      name: `PR Risk Scorer (${runSuffix})`,
      description: 'Phase 3A real deterministic workflow execution demo',
      draftGraph: buildDemoSampleWorkflowGraph(),
    });

    const published = await pubRepo.publishWorkflow(actor, createdWorkflow.id);

    const demoInput = {
      repository: 'flowforge/core',
      changedFiles: 6,
      divisor: 2,
      metadata: { author: 'ada', branch: 'feat/deterministic-runtime' },
    };
    const idempotencyKey = `demo-run-${runSuffix}`;

    const execRequest = await executionRepo.createExecutionRequest(actor, {
      workflowId: createdWorkflow.id,
      workflowVersionId: published.workflowVersionId,
      triggerType: 'MANUAL',
      input: demoInput,
      idempotencyKey,
    });

    const runResult = await runner.runExecution(execRequest.execution.id);
    if (runResult.outcome !== 'completed') {
      throw new Error(
        `Demo execution did not complete as expected (outcome=${runResult.outcome}).`,
      );
    }

    const checkpointList = await nodeRepo.listNodeExecutionCheckpoints(
      actor,
      execRequest.execution.id,
    );
    const checkpointDetails = await Promise.all(
      checkpointList.items.map((cp) =>
        nodeRepo.getNodeExecutionCheckpoint(actor, execRequest.execution.id, cp.nodeId),
      ),
    );
    const events = await eventRepo.listExecutionEvents(actor, execRequest.execution.id);
    const persistedOutbox = await prisma.outboxEvent.findUnique({
      where: { id: execRequest.outboxEventId },
      select: { status: true },
    });

    const lines = [
      '=== FlowForge AI — Phase 3A Deterministic Workflow Execution Demo ===',
      `Database Target    : ${identity.currentDatabase} (${parsedTarget.hostname}:${parsedTarget.port})`,
      `Workspace ID       : ${workspace.id} (${workspace.slug})`,
      `Demo Owner User ID : ${ownerUser.id}`,
      `Workflow ID        : ${createdWorkflow.id}`,
      `Published Version  : ${published.workflowVersionId} (v${published.versionNumber})`,
      `Execution ID       : ${runResult.execution.id}`,
      `OutboxEvent ID     : ${execRequest.outboxEventId}`,
      `OutboxEvent Status : ${persistedOutbox?.status ?? 'UNKNOWN'} (demo invokes runner directly; bypasses outbox delivery — no broker/relay yet)`,
      `Idempotency Key    : ${idempotencyKey}`,
      `Execution Status   : ${runResult.execution.status}`,
      `Executed Nodes     : ${runResult.executedNodeIds.join(' -> ')}`,
      `Execution Input    : ${JSON.stringify(demoInput)}`,
      `Computed Output    : ${JSON.stringify(runResult.output)}`,
      'Node Checkpoints   :',
      ...checkpointDetails.map(
        (cp) =>
          `  - ${cp.nodeId} [${cp.nodeType}] attempt=${cp.attempt} status=${cp.status} output=${JSON.stringify(cp.output)}`,
      ),
      'Execution Events   :',
      ...events.items.map((ev) => `  - #${ev.sequence} ${ev.type}`),
      '',
      `Optional scoped cleanup command:`,
      `  pnpm --filter @flowforge/worker demo:cleanup -- --workspace-id ${workspace.id} --user-id ${ownerUser.id}`,
    ];

    process.stdout.write(`${lines.join('\n')}\n`);
  } finally {
    await prisma.$disconnect();
  }
}

async function runCli(): Promise<void> {
  try {
    await runPhase3ADemo();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Phase 3A demo failed: ${message}\n`);
    process.exitCode = 1;
  }
}

const entryArg = process.argv[1];
if (entryArg && pathToFileURL(entryArg).href === import.meta.url) {
  void runCli();
}
