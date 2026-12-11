import { pathToFileURL } from 'node:url';
import { createPrismaClient, EXECUTION_AGGREGATE_TYPE } from '@flowforge/database';
import {
  assertDemoDatabaseUrl,
  getDemoDatabaseUrl,
  verifyDemoDatabaseIdentity,
} from './demo-safety.js';
import { DEMO_USER_EMAIL_DOMAIN, DEMO_WORKSPACE_SLUG_PREFIX } from './run-demo.js';

const RESOURCE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

interface CleanupCliArgs {
  readonly workspaceId: string;
  readonly userId: string | null;
}

export function parseCleanupArgs(argv: readonly string[]): CleanupCliArgs {
  let workspaceId: string | null = null;
  let userId: string | null = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--workspace-id') {
      const value = argv[i + 1];
      if (!value || !RESOURCE_ID_PATTERN.test(value)) {
        throw new Error('Cleanup requires a valid --workspace-id <id> value.');
      }
      workspaceId = value;
      i += 1;
    } else if (arg === '--user-id') {
      const value = argv[i + 1];
      if (!value || !RESOURCE_ID_PATTERN.test(value)) {
        throw new Error('Cleanup --user-id requires a valid <id> value.');
      }
      userId = value;
      i += 1;
    }
  }

  if (!workspaceId) {
    throw new Error(
      'Refusing un-scoped cleanup: pass --workspace-id <id> (and optional --user-id <id>).',
    );
  }

  return { workspaceId, userId };
}

export async function cleanupDemoRecords(args: CleanupCliArgs): Promise<void> {
  const demoUrl = getDemoDatabaseUrl();
  assertDemoDatabaseUrl(demoUrl);
  const prisma = createPrismaClient({ connectionString: demoUrl });

  try {
    await verifyDemoDatabaseIdentity(prisma);

    const targetWorkspace = await prisma.workspace.findUnique({
      where: { id: args.workspaceId },
      select: { id: true, slug: true },
    });

    if (!targetWorkspace) {
      throw new Error(`Demo workspace '${args.workspaceId}' was not found in flowforge_dev.`);
    }

    if (!targetWorkspace.slug.startsWith(DEMO_WORKSPACE_SLUG_PREFIX)) {
      throw new Error(
        `Refusing to clean up non-demo workspace '${targetWorkspace.id}' (slug does not start with '${DEMO_WORKSPACE_SLUG_PREFIX}').`,
      );
    }

    let deletedCounts: Record<string, number> = {};

    await prisma.$transaction(async (tx) => {
      const executions = await tx.execution.findMany({
        where: { workspaceId: targetWorkspace.id },
        select: { id: true },
      });
      const executionIds = executions.map((e) => e.id);

      const approvals =
        executionIds.length > 0
          ? await tx.approvalRequest.deleteMany({
              where: { executionId: { in: executionIds } },
            })
          : { count: 0 };
      const nodes =
        executionIds.length > 0
          ? await tx.nodeExecution.deleteMany({
              where: { executionId: { in: executionIds } },
            })
          : { count: 0 };
      const events =
        executionIds.length > 0
          ? await tx.executionEvent.deleteMany({
              where: { executionId: { in: executionIds } },
            })
          : { count: 0 };
      const outbox =
        executionIds.length > 0
          ? await tx.outboxEvent.deleteMany({
              where: {
                aggregateType: EXECUTION_AGGREGATE_TYPE,
                aggregateId: { in: executionIds },
              },
            })
          : { count: 0 };
      const deletedExecs = await tx.execution.deleteMany({
        where: { workspaceId: targetWorkspace.id },
      });
      const versions = await tx.workflowVersion.deleteMany({
        where: { workflow: { workspaceId: targetWorkspace.id } },
      });
      const workflows = await tx.workflow.deleteMany({
        where: { workspaceId: targetWorkspace.id },
      });
      const members = await tx.workspaceMember.deleteMany({
        where: { workspaceId: targetWorkspace.id },
      });
      const workspaceDel = await tx.workspace.delete({
        where: { id: targetWorkspace.id },
      });

      let deletedUsers = 0;
      if (args.userId) {
        const candidateUser = await tx.user.findUnique({
          where: { id: args.userId },
          select: { id: true, email: true, _count: { select: { memberships: true } } },
        });
        if (
          candidateUser &&
          candidateUser.email.endsWith(DEMO_USER_EMAIL_DOMAIN) &&
          candidateUser._count.memberships === 0
        ) {
          await tx.user.delete({ where: { id: candidateUser.id } });
          deletedUsers = 1;
        }
      }

      deletedCounts = {
        approvalRequest: approvals.count,
        nodeExecution: nodes.count,
        executionEvent: events.count,
        outboxEvent: outbox.count,
        execution: deletedExecs.count,
        workflowVersion: versions.count,
        workflow: workflows.count,
        workspaceMember: members.count,
        workspace: workspaceDel ? 1 : 0,
        user: deletedUsers,
      };
    });

    process.stdout.write(
      `Cleaned up demo workspace '${targetWorkspace.id}': ${JSON.stringify(deletedCounts)}\n`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

async function runCli(): Promise<void> {
  try {
    const parsedArgs = parseCleanupArgs(process.argv.slice(2));
    await cleanupDemoRecords(parsedArgs);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Demo cleanup failed: ${message}\n`);
    process.exitCode = 1;
  }
}

const entryArg = process.argv[1];
if (entryArg && pathToFileURL(entryArg).href === import.meta.url) {
  void runCli();
}
