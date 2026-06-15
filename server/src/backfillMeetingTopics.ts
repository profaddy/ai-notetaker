import "dotenv/config";
import { PrismaPg } from "@prisma/adapter-pg";
import { Prisma, PrismaClient } from "../generated/prisma/client";
import { Pool } from "pg";
import { z } from "zod";

const env = z
  .object({
    DATABASE_URL: z.string().min(1),
    DATABASE_SSL_REJECT_UNAUTHORIZED: z.string().optional(),
  })
  .parse(process.env);

const sslRejectUnauthorized =
  env.DATABASE_SSL_REJECT_UNAUTHORIZED === undefined
    ? true
    : !["0", "false", "no"].includes(env.DATABASE_SSL_REJECT_UNAUTHORIZED.toLowerCase());

const pool = createPgPool(env.DATABASE_URL, sslRejectUnauthorized);

const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

type ParsedSummary = {
  meetingTitle: string;
  executiveSummary: string;
  decisionsMade: string[];
  actionItems: { assignee: string; task: string; deadline?: string }[];
};

function safeJsonParse(input: string) {
  try {
    return JSON.parse(input);
  } catch {
    return null;
  }
}

function toNullablePrismaJson(value: unknown): Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput {
  if (value === null) return Prisma.DbNull;
  return value as Prisma.InputJsonValue;
}

function createPgPool(databaseUrl: string, rejectUnauthorized: boolean) {
  const url = new URL(databaseUrl);

  const needsSsl =
    url.searchParams.get("sslmode") === "require" ||
    url.hostname.endsWith("supabase.co") ||
    (url.hostname !== "localhost" && url.hostname !== "127.0.0.1");

  if (needsSsl) {
    // Let the explicit pg ssl config control certificate validation.
    url.searchParams.delete("sslmode");
    url.searchParams.delete("sslcert");
    url.searchParams.delete("sslkey");
    url.searchParams.delete("sslrootcert");
  }

  return new Pool({
    connectionString: url.toString(),
    ...(needsSsl ? { ssl: { rejectUnauthorized } } : {}),
    connectionTimeoutMillis: 20_000,
  });
}

function parseMeetingSummary(input: unknown): ParsedSummary | null {
  if (!input || typeof input !== "object") return null;
  const obj = input as Record<string, unknown>;

  const meetingTitle = typeof obj.meetingTitle === "string" ? obj.meetingTitle : "";
  const executiveSummary = typeof obj.executiveSummary === "string" ? obj.executiveSummary : "";
  const decisionsMade = Array.isArray(obj.decisionsMade) ? obj.decisionsMade.filter((x): x is string => typeof x === "string") : [];

  const actionItemsRaw = Array.isArray(obj.actionItems) ? obj.actionItems : [];
  const actionItems = actionItemsRaw
    .map((x) => {
      if (!x || typeof x !== "object") return null;
      const o = x as Record<string, unknown>;
      const assignee = typeof o.assignee === "string" ? o.assignee : "";
      const task = typeof o.task === "string" ? o.task : "";
      const deadline = typeof o.deadline === "string" ? o.deadline : undefined;
      if (!assignee && !task && !deadline) return null;
      return { assignee, task, deadline };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  if (!("meetingTitle" in obj) && !("executiveSummary" in obj) && !("decisionsMade" in obj) && !("actionItems" in obj)) {
    return null;
  }

  return { meetingTitle, executiveSummary, decisionsMade, actionItems };
}

function normalizeMeetingSummary(input: unknown) {
  const summary = parseMeetingSummary(input);
  if (!summary) return null;
  return {
    meetingTitle: summary.meetingTitle,
    executiveSummary: summary.executiveSummary,
    decisionsMade: summary.decisionsMade,
    actionItems: summary.actionItems,
  };
}

function extractTopicAndPoint(input: string): { topic: string; point: string } {
  const bracket = input.match(/^\s*\[([^\]]+)\]\s*(.+)\s*$/);
  if (bracket) return { topic: bracket[1].trim(), point: bracket[2].trim() };

  const dashIdx = input.indexOf(" - ");
  if (dashIdx > 0) {
    const left = input.slice(0, dashIdx).trim();
    const right = input.slice(dashIdx + 3).trim();
    if (left && right) return { topic: left, point: right };
  }

  const colonIdx = input.indexOf(": ");
  if (colonIdx > 0) {
    const left = input.slice(0, colonIdx).trim();
    const right = input.slice(colonIdx + 2).trim();
    if (left && right) return { topic: left, point: right };
  }

  return { topic: "General", point: input.trim() };
}

function groupTopicPoints(decisionsMade: string[]) {
  const groups = new Map<string, string[]>();

  for (const raw of decisionsMade) {
    const s = raw.trim();
    if (!s) continue;
    const { topic, point } = extractTopicAndPoint(s);
    const safeTopic = topic || "General";
    if (!groups.has(safeTopic)) groups.set(safeTopic, []);
    groups.get(safeTopic)!.push(point);
  }

  return Array.from(groups.entries()).map(([topic, points]) => ({ topic, points }));
}

function splitTopicPoints(points: string[]) {
  const summary: string[] = [];
  const discussion: string[] = [];
  const other: string[] = [];

  for (const raw of points) {
    const s = raw.trim();
    if (!s) continue;
    const lower = s.toLowerCase();

    if (lower.startsWith("summary:")) {
      summary.push(s.slice("summary:".length).trim());
      continue;
    }

    if (lower.startsWith("discussion:")) {
      discussion.push(s.slice("discussion:".length).trim());
      continue;
    }

    other.push(s);
  }

  return { summary, discussion, other };
}

function buildMeetingTopicRows(summaryJson: unknown) {
  const summary = parseMeetingSummary(summaryJson);
  if (!summary) return [];

  return groupTopicPoints(summary.decisionsMade).map((group) => {
    const split = splitTopicPoints(group.points);
    const displayTopic = group.topic || "General";
    return {
      normalizedTopic: displayTopic.trim().toLowerCase() || "general",
      displayTopic,
      summaryPoints: split.summary,
      discussionPoints: split.discussion,
      otherPoints: split.other,
    };
  });
}

function extractLegacyRawText(summaryJson: unknown) {
  if (!summaryJson || typeof summaryJson !== "object") return null;
  const rawText = (summaryJson as Record<string, unknown>).rawText;
  return typeof rawText === "string" ? rawText : null;
}

async function main() {
  const meetings = await prisma.meeting.findMany({
    where: {
      OR: [{ summaryJson: { not: Prisma.AnyNull } }, { summaryRawJson: { not: Prisma.AnyNull } }, { summaryRawText: { not: null } }],
    },
    select: {
      id: true,
      summaryJson: true,
      summaryRawJson: true,
      summaryRawText: true,
    },
  });

  let updatedCount = 0;

  for (const meeting of meetings) {
    const legacyRawText = extractLegacyRawText(meeting.summaryJson);
    const rawText =
      meeting.summaryRawText ??
      legacyRawText ??
      (meeting.summaryRawJson ? JSON.stringify(meeting.summaryRawJson) : null);

    const rawJson =
      meeting.summaryRawJson ??
      (rawText ? safeJsonParse(rawText) : null) ??
      normalizeMeetingSummary(meeting.summaryJson);

    const normalizedSummary =
      normalizeMeetingSummary(meeting.summaryJson) ??
      normalizeMeetingSummary(rawJson) ??
      (rawText ? { rawText } : meeting.summaryJson);

    const topicRows = buildMeetingTopicRows(normalizedSummary);

    await prisma.$transaction(async (tx) => {
      await tx.meeting.update({
        where: { id: meeting.id },
        data: {
          summaryJson: toNullablePrismaJson(normalizedSummary),
          summaryRawJson: toNullablePrismaJson(rawJson),
          summaryRawText: rawText,
        },
      });

      await tx.meetingTopic.deleteMany({ where: { meetingId: meeting.id } });

      if (topicRows.length) {
        await tx.meetingTopic.createMany({
          data: topicRows.map((row) => ({
            meetingId: meeting.id,
            ...row,
          })),
        });
      }
    });

    updatedCount += 1;
  }

  console.log(`Backfilled ${updatedCount} meeting(s).`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });
