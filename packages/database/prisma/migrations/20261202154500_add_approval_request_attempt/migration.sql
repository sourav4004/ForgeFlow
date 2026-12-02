-- AlterTable
ALTER TABLE "ApprovalRequest" ADD COLUMN     "nodeAttempt" INTEGER NOT NULL DEFAULT 1;

-- CreateIndex
CREATE UNIQUE INDEX "ApprovalRequest_nodeExecutionId_nodeAttempt_key" ON "ApprovalRequest"("nodeExecutionId", "nodeAttempt");
