# Integration map

Read the [runtime architecture](../../ARCHITECTURE.md) for control flow and [Prisma schema](../../packages/database/prisma/schema.prisma) for current fields and constraints.

## Data ownership

| Aggregate | Durable state                                           | Boundary                                                                                       |
| --------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Identity  | User, AuthSession, Workspace, WorkspaceMember           | Derive the actor from authentication and verify membership for the selected workspace.         |
| Knowledge | Document, DocumentChunk                                 | Private file bytes live outside the database. Chunks and vectors share the document workspace. |
| Design    | Workflow, WorkflowVersion                               | Publish a snapshot before execution. Keep versions immutable.                                  |
| Execution | Execution, NodeExecution, ExecutionEvent, LlmInvocation | Use leases, checkpoints, invocation state and pinned inputs when resuming.                     |
| Delivery  | OutboxEvent                                             | Persist admission and the dispatch request together. Relays handle at-least-once delivery.     |

The schema also contains ApprovalRequest. Its presence does not imply a general-purpose approval runtime.

## HTTP surface

Routes share `/api/v1`. Controllers and DTOs are authoritative for permission and validation details.

| Method  | Path                                                                 |
| ------- | -------------------------------------------------------------------- |
| `GET`   | `/health`                                                            |
| `POST`  | `/auth/register`                                                     |
| `POST`  | `/auth/login`                                                        |
| `POST`  | `/auth/refresh`                                                      |
| `POST`  | `/auth/logout`                                                       |
| `GET`   | `/auth/me`                                                           |
| `POST`  | `/workspaces`                                                        |
| `GET`   | `/workspaces`                                                        |
| `GET`   | `/workspaces/:workspaceId`                                           |
| `POST`  | `/workspaces/:workspaceId/workflows`                                 |
| `GET`   | `/workspaces/:workspaceId/workflows`                                 |
| `GET`   | `/workspaces/:workspaceId/workflows/:workflowId`                     |
| `PATCH` | `/workspaces/:workspaceId/workflows/:workflowId`                     |
| `POST`  | `/workspaces/:workspaceId/workflows/:workflowId/publish`             |
| `GET`   | `/workspaces/:workspaceId/workflows/:workflowId/versions`            |
| `GET`   | `/workspaces/:workspaceId/workflows/:workflowId/versions/:versionId` |
| `POST`  | `/workspaces/:workspaceId/workflows/:workflowId/executions`          |
| `GET`   | `/workspaces/:workspaceId/workflows/:workflowId/executions`          |
| `GET`   | `/workspaces/:workspaceId/executions`                                |
| `GET`   | `/workspaces/:workspaceId/executions/:executionId`                   |
| `GET`   | `/workspaces/:workspaceId/executions/:executionId/events`            |
| `GET`   | `/workspaces/:workspaceId/executions/:executionId/nodes`             |
| `POST`  | `/workspaces/:workspaceId/documents`                                 |
| `GET`   | `/workspaces/:workspaceId/documents`                                 |
| `GET`   | `/workspaces/:workspaceId/documents/:documentId`                     |

## Console

The Next.js app provides registration and login plus workspace, document, workflow and execution pages under `/app`. Status views use polling. The proposed chat interface will consume agent-specific endpoints once implemented.
