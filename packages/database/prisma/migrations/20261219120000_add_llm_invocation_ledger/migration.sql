-- CreateEnum
CREATE TYPE "LlmInvocationStatus" AS ENUM ('REQUEST_STARTED', 'RESPONSE_STORED', 'COMPLETED', 'OUTCOME_UNKNOWN', 'FAILED');

-- CreateTable
CREATE TABLE "LlmInvocation" (
    "id" TEXT NOT NULL,
    "executionId" TEXT NOT NULL,
    "nodeExecutionId" TEXT NOT NULL,
    "nodeId" TEXT NOT NULL,
    "nodeAttempt" INTEGER NOT NULL,
    "provider" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "requestFingerprint" TEXT NOT NULL,
    "status" "LlmInvocationStatus" NOT NULL DEFAULT 'REQUEST_STARTED',
    "providerResponseId" TEXT,
    "response" JSONB,
    "error" JSONB,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "responseStoredAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LlmInvocation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "LlmInvocation_executionId_status_idx" ON "LlmInvocation"("executionId", "status");

-- CreateIndex
CREATE INDEX "LlmInvocation_nodeExecutionId_idx" ON "LlmInvocation"("nodeExecutionId");

-- CreateIndex
CREATE UNIQUE INDEX "LlmInvocation_executionId_nodeId_key" ON "LlmInvocation"("executionId", "nodeId");

-- AddForeignKey
ALTER TABLE "LlmInvocation" ADD CONSTRAINT "LlmInvocation_executionId_fkey" FOREIGN KEY ("executionId") REFERENCES "Execution"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LlmInvocation" ADD CONSTRAINT "LlmInvocation_nodeExecutionId_fkey" FOREIGN KEY ("nodeExecutionId") REFERENCES "NodeExecution"("id") ON DELETE CASCADE ON UPDATE CASCADE;
