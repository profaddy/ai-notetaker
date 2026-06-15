-- AlterTable
ALTER TABLE "Meeting" ADD COLUMN     "summaryRawJson" JSONB,
ADD COLUMN     "summaryRawText" TEXT;

-- CreateTable
CREATE TABLE "MeetingTopic" (
    "id" TEXT NOT NULL,
    "meetingId" TEXT NOT NULL,
    "normalizedTopic" TEXT NOT NULL,
    "displayTopic" TEXT NOT NULL,
    "summaryPoints" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "discussionPoints" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "otherPoints" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MeetingTopic_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "MeetingTopic_meetingId_idx" ON "MeetingTopic"("meetingId");

-- CreateIndex
CREATE INDEX "MeetingTopic_normalizedTopic_idx" ON "MeetingTopic"("normalizedTopic");

-- CreateIndex
CREATE UNIQUE INDEX "MeetingTopic_meetingId_normalizedTopic_key" ON "MeetingTopic"("meetingId", "normalizedTopic");

-- AddForeignKey
ALTER TABLE "MeetingTopic" ADD CONSTRAINT "MeetingTopic_meetingId_fkey" FOREIGN KEY ("meetingId") REFERENCES "Meeting"("id") ON DELETE CASCADE ON UPDATE CASCADE;
