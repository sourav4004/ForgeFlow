-- CreateTable
CREATE TABLE "Conversation" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Conversation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Message" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "citations" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Message_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AgentRun" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "inputMessageId" TEXT NOT NULL,
    "finalMessageId" TEXT,
    "documentIds" TEXT[] NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "createdConversation" BOOLEAN NOT NULL DEFAULT false,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "model" TEXT,
    "mode" TEXT NOT NULL,
    "promptVersion" TEXT NOT NULL DEFAULT 'v1',
    "actions" INTEGER NOT NULL DEFAULT 0,
    "searches" INTEGER NOT NULL DEFAULT 0,
    "rewrites" INTEGER NOT NULL DEFAULT 0,
    "turns" INTEGER NOT NULL DEFAULT 0,
    "generations" INTEGER NOT NULL DEFAULT 0,
    "tokens" INTEGER NOT NULL DEFAULT 0,
    "embeddings" INTEGER NOT NULL DEFAULT 0,
    "deadline" TIMESTAMP(3) NOT NULL,
    "limits" JSONB NOT NULL,
    "leaseOwner" TEXT,
    "leaseToken" TEXT,
    "leaseExpiresAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    "stopReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "AgentRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AgentStep" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "ordinal" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'RUNNING',
    "toolName" TEXT,
    "summary" TEXT NOT NULL,
    "fingerprint" TEXT,
    "providerState" TEXT,
    "result" JSONB,
    "evidence" JSONB,
    "tokens" INTEGER NOT NULL DEFAULT 0,
    "durationMs" INTEGER,
    "resultCount" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AgentStep_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Conversation_workspaceId_ownerId_updatedAt_id_idx" ON "Conversation"("workspaceId", "ownerId", "updatedAt", "id");

-- CreateIndex
CREATE INDEX "Conversation_ownerId_idx" ON "Conversation"("ownerId");

-- CreateIndex
CREATE UNIQUE INDEX "Conversation_id_workspaceId_ownerId_key" ON "Conversation"("id", "workspaceId", "ownerId");

-- CreateIndex
CREATE INDEX "Message_conversationId_createdAt_id_idx" ON "Message"("conversationId", "createdAt", "id");

-- CreateIndex
CREATE UNIQUE INDEX "Message_id_conversationId_key" ON "Message"("id", "conversationId");

-- CreateIndex
CREATE INDEX "AgentRun_conversationId_createdAt_id_idx" ON "AgentRun"("conversationId", "createdAt", "id");

-- CreateIndex
CREATE INDEX "AgentRun_status_leaseExpiresAt_idx" ON "AgentRun"("status", "leaseExpiresAt");

-- CreateIndex
CREATE INDEX "AgentRun_status_deadline_idx" ON "AgentRun"("status", "deadline");

-- CreateIndex
CREATE UNIQUE INDEX "AgentRun_workspaceId_actorId_idempotencyKey_key" ON "AgentRun"("workspaceId", "actorId", "idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "AgentRun_inputMessageId_conversationId_key" ON "AgentRun"("inputMessageId", "conversationId");

-- CreateIndex
CREATE UNIQUE INDEX "AgentRun_finalMessageId_conversationId_key" ON "AgentRun"("finalMessageId", "conversationId");

-- CreateIndex
CREATE UNIQUE INDEX "AgentStep_runId_ordinal_key" ON "AgentStep"("runId", "ordinal");

-- AddForeignKey
ALTER TABLE "Conversation" ADD CONSTRAINT "Conversation_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Conversation" ADD CONSTRAINT "Conversation_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Message" ADD CONSTRAINT "Message_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgentRun" ADD CONSTRAINT "AgentRun_conversationId_workspaceId_actorId_fkey" FOREIGN KEY ("conversationId", "workspaceId", "actorId") REFERENCES "Conversation"("id", "workspaceId", "ownerId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgentRun" ADD CONSTRAINT "AgentRun_inputMessageId_conversationId_fkey" FOREIGN KEY ("inputMessageId", "conversationId") REFERENCES "Message"("id", "conversationId") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "AgentRun" ADD CONSTRAINT "AgentRun_finalMessageId_conversationId_fkey" FOREIGN KEY ("finalMessageId", "conversationId") REFERENCES "Message"("id", "conversationId") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "AgentStep" ADD CONSTRAINT "AgentStep_runId_fkey" FOREIGN KEY ("runId") REFERENCES "AgentRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Prevent overlapping work, even across concurrent admissions with different keys.
CREATE UNIQUE INDEX "AgentRun_one_active_per_conversation" ON "AgentRun" ("conversationId")
    WHERE "status" IN ('PENDING', 'RUNNING');

ALTER TABLE "Conversation" ADD CONSTRAINT "Conversation_title_bound"
    CHECK (char_length("title") BETWEEN 1 AND 120);

ALTER TABLE "Message" ADD CONSTRAINT "Message_content_bound" CHECK (
    ("role" = 'USER' AND char_length("content") BETWEEN 1 AND 2000 AND "citations" IS NULL) OR
    ("role" = 'ASSISTANT' AND char_length("content") BETWEEN 1 AND 16000)
);

ALTER TABLE "AgentRun" ADD CONSTRAINT "AgentRun_valid_request" CHECK (
    "status" IN ('PENDING', 'RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED', 'OUTCOME_UNKNOWN') AND
    "mode" IN ('gemini', 'demo') AND cardinality("documentIds") BETWEEN 1 AND 5 AND
    char_length("idempotencyKey") BETWEEN 1 AND 128 AND
    least("actions", "searches", "rewrites", "turns", "generations", "tokens", "embeddings") >= 0
);

ALTER TABLE "AgentStep" ADD CONSTRAINT "AgentStep_valid_checkpoint" CHECK (
    "kind" IN ('PLAN', 'TOOL', 'FINAL') AND "status" IN ('RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED') AND
    "providerState" IN ('REQUEST_STARTED', 'RESPONSE_STORED', 'COMPLETED', 'OUTCOME_UNKNOWN', 'FAILED') AND
    "tokens" >= 0 AND "ordinal" >= 0 AND char_length("summary") BETWEEN 1 AND 256 AND
    octet_length("result"::text) <= 262144 AND octet_length("evidence"::text) <= 262144
);
