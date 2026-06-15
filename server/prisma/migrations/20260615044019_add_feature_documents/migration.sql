-- CreateTable
CREATE TABLE "FeatureDocument" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "prompt" TEXT NOT NULL,
    "documentText" TEXT NOT NULL,
    "model" TEXT,
    "sourceMeetingIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FeatureDocument_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "FeatureDocument_projectId_createdAt_idx" ON "FeatureDocument"("projectId", "createdAt");

-- CreateIndex
CREATE INDEX "FeatureDocument_createdById_createdAt_idx" ON "FeatureDocument"("createdById", "createdAt");

-- AddForeignKey
ALTER TABLE "FeatureDocument" ADD CONSTRAINT "FeatureDocument_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FeatureDocument" ADD CONSTRAINT "FeatureDocument_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
