import "dotenv/config";
import cors from "cors";
import express from "express";
import morgan from "morgan";
import { WebSocketServer } from "ws";
import { z } from "zod";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client";
import { Pool } from "pg";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import nodemailer from "nodemailer";

const envSchema = z.object({
  PORT: z.string().optional(),
  CORS_ORIGIN: z.string().optional(),
  DATABASE_URL: z.string().min(1),
  DATABASE_SSL_REJECT_UNAUTHORIZED: z.string().optional(),
  AUTH_JWT_SECRET: z.string().min(16),
  ENABLE_BOT: z.string().optional(),
  SMTP_HOST: z.string().min(1).optional(),
  SMTP_PORT: z.string().optional(),
  SMTP_USER: z.string().min(1).optional(),
  SMTP_PASS: z.string().min(1).optional(),
  SMTP_SECURE: z.string().optional(),
  SMTP_FROM: z.string().min(1).optional(),
  OLLAMA_API_KEY: z.string().min(1).optional(),
  OLLAMA_HOST: z.string().url().optional(),
  OLLAMA_MODEL: z.string().min(1).optional(),
  BOT_HEADLESS: z.string().optional(),
  BOT_USER_DATA_DIR: z.string().optional(),
  BOT_NAME: z.string().optional(),
});

const env = envSchema.parse(process.env);

const isLambda = Boolean(
  process.env.AWS_LAMBDA_FUNCTION_NAME ||
    process.env.LAMBDA_TASK_ROOT ||
    process.env.AWS_EXECUTION_ENV ||
    process.env.IS_LAMBDA,
);

const sslRejectUnauthorized =
  env.DATABASE_SSL_REJECT_UNAUTHORIZED === undefined
    ? true
    : !["0", "false", "no"].includes(env.DATABASE_SSL_REJECT_UNAUTHORIZED.toLowerCase());

const pool = createPgPool(env.DATABASE_URL, sslRejectUnauthorized);
const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter });

const port = env.PORT ? Number(env.PORT) : 4000;
const corsOrigin = env.CORS_ORIGIN ?? "http://localhost:3000";
const ollamaHost = (env.OLLAMA_HOST ?? "https://ollama.com").replace(/\/$/, "");
const ollamaModel = env.OLLAMA_MODEL ?? "gpt-oss:120b";

const botEnabled = !isLambda && (env.ENABLE_BOT ? !["0", "false", "no"].includes(env.ENABLE_BOT.toLowerCase()) : true);

type AuthedUser = { id: string; email: string };
type AuthedRequest = express.Request & { user: AuthedUser };

function requireAuth(req: express.Request, res: express.Response): req is AuthedRequest {
  const header = req.header("authorization") ?? "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    res.status(401).json({ error: "Missing Authorization Bearer token" });
    return false;
  }

  try {
    const payload = jwt.verify(match[1], env.AUTH_JWT_SECRET) as { userId: string; email: string };
    (req as AuthedRequest).user = { id: payload.userId, email: payload.email };
    return true;
  } catch {
    res.status(401).json({ error: "Invalid token" });
    return false;
  }
}

async function ensureDefaultProjectForUser(userId: string) {
  const existing = await prisma.project.findFirst({
    where: { members: { some: { userId } } },
    orderBy: { updatedAt: "desc" },
    select: { id: true },
  });
  if (existing) return existing.id;

  const project = await prisma.project.create({
    data: {
      name: "Personal",
      ownerId: userId,
      members: { create: [{ userId, role: "OWNER" }] },
    },
    select: { id: true },
  });

  return project.id;
}

async function assertProjectAccess(userId: string, projectId: string) {
  const membership = await prisma.projectMember.findUnique({
    where: { projectId_userId: { projectId, userId } },
    select: { id: true },
  });
  return Boolean(membership);
}

async function getMeetingIfUserCanAccess(userId: string, meetingId: string) {
  const meeting = await prisma.meeting.findUnique({ where: { id: meetingId } });
  if (!meeting) return null;
  const canAccess = await assertProjectAccess(userId, meeting.projectId);
  if (!canAccess) return null;
  return meeting;
}

type BotManager = {
  start: (args: { meetingId: string; meetUrl: string }) => Promise<unknown>;
  stop: (sessionId: string) => Promise<unknown | null>;
  listSessions: () => unknown[];
};

let bot: BotManager | null = null;
let botLoader: Promise<BotManager | null> | null = null;

async function getBotManager() {
  if (!botEnabled) return null;
  if (bot) return bot;
  if (!botLoader) {
    botLoader = (async () => {
      const mod = (await eval('import("./meetBot")')) as {
        MeetBotManager: new (args: {
          env: { headless: boolean; userDataDir?: string; botName: string };
          onTranscriptChunk: (args: { meetingId: string; speaker?: string; text: string; at: Date }) => Promise<void>;
          onMeetingEnded: (args: { meetingId: string }) => Promise<void>;
        }) => BotManager;
      };

      bot = new mod.MeetBotManager({
        env: {
          headless: env.BOT_HEADLESS ? !["0", "false", "no"].includes(env.BOT_HEADLESS.toLowerCase()) : true,
          userDataDir: env.BOT_USER_DATA_DIR || undefined,
          botName: env.BOT_NAME ?? "AI Note Taker",
        },
        onTranscriptChunk: async ({ meetingId, speaker, text, at }) => {
          await prisma.transcriptChunk.create({
            data: {
              meetingId,
              speaker,
              text,
              at,
            },
          });
          await appendTranscriptToMeeting(meetingId, speaker, text, at);
        },
        onMeetingEnded: async ({ meetingId }) => {
          await finalizeMeeting(meetingId);
        },
      });

      return bot;
    })().catch((error) => {
      botLoader = null;
      throw error;
    });
  }
  return botLoader;
}

const app = express();
app.use(cors({ origin: corsOrigin, credentials: true }));
app.use(express.json({ limit: "2mb" }));
app.use(morgan("dev"));

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

const registerBody = z.object({
  email: z.string().email(),
  password: z.string().min(8),
  name: z.string().min(1).optional(),
});

app.post("/api/auth/register", async (req, res) => {
  const body = registerBody.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: body.error.flatten() });

  const email = body.data.email.toLowerCase().trim();
  const existing = await prisma.user.findUnique({ where: { email }, select: { id: true } });
  if (existing) return res.status(409).json({ error: "Email already in use" });

  const passwordHash = await bcrypt.hash(body.data.password, 10);
  const user = await prisma.user.create({
    data: { email, passwordHash, name: body.data.name },
    select: { id: true, email: true, name: true },
  });

  await ensureDefaultProjectForUser(user.id);

  const token = jwt.sign({ userId: user.id, email: user.email }, env.AUTH_JWT_SECRET, { expiresIn: "7d" });
  res.status(201).json({ token, user });
});

const loginBody = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

app.post("/api/auth/login", async (req, res) => {
  const body = loginBody.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: body.error.flatten() });

  const email = body.data.email.toLowerCase().trim();
  const user = await prisma.user.findUnique({
    where: { email },
    select: { id: true, email: true, name: true, passwordHash: true },
  });
  if (!user) return res.status(401).json({ error: "Invalid credentials" });

  const ok = await bcrypt.compare(body.data.password, user.passwordHash);
  if (!ok) return res.status(401).json({ error: "Invalid credentials" });

  await ensureDefaultProjectForUser(user.id);

  const token = jwt.sign({ userId: user.id, email: user.email }, env.AUTH_JWT_SECRET, { expiresIn: "7d" });
  res.json({ token, user: { id: user.id, email: user.email, name: user.name } });
});

app.get("/api/auth/me", async (req, res) => {
  if (!requireAuth(req, res)) return;
  const user = await prisma.user.findUnique({
    where: { id: req.user.id },
    select: { id: true, email: true, name: true, createdAt: true },
  });
  res.json({ user });
});

const createProjectBody = z.object({
  name: z.string().min(1),
  slackChannelEmail: z.string().email().optional(),
  teamsChannelEmail: z.string().email().optional(),
});

app.post("/api/projects", async (req, res) => {
  if (!requireAuth(req, res)) return;
  const body = createProjectBody.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: body.error.flatten() });

  const project = await prisma.project.create({
    data: {
      name: body.data.name,
      ownerId: req.user.id,
      slackChannelEmail: body.data.slackChannelEmail,
      teamsChannelEmail: body.data.teamsChannelEmail,
      members: { create: [{ userId: req.user.id, role: "OWNER" }] },
    },
  });

  res.status(201).json({ project });
});

const updateProjectBody = z.object({
  name: z.string().min(1).optional(),
  slackChannelEmail: z.string().email().nullable().optional(),
  teamsChannelEmail: z.string().email().nullable().optional(),
});

app.patch("/api/projects/:id", async (req, res) => {
  if (!requireAuth(req, res)) return;
  const projectId = req.params.id;
  const canAccess = await assertProjectAccess(req.user.id, projectId);
  if (!canAccess) return res.status(403).json({ error: "No access to project" });

  const body = updateProjectBody.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: body.error.flatten() });

  const project = await prisma.project.update({
    where: { id: projectId },
    data: {
      ...(body.data.name !== undefined ? { name: body.data.name } : {}),
      ...(body.data.slackChannelEmail !== undefined ? { slackChannelEmail: body.data.slackChannelEmail } : {}),
      ...(body.data.teamsChannelEmail !== undefined ? { teamsChannelEmail: body.data.teamsChannelEmail } : {}),
    },
  });

  res.json({ project });
});

app.get("/api/projects", async (req, res) => {
  if (!requireAuth(req, res)) return;
  const projects = await prisma.project.findMany({
    where: { members: { some: { userId: req.user.id } } },
    orderBy: { updatedAt: "desc" },
  });
  res.json({ projects });
});

const createMeetingBody = z.object({
  title: z.string().min(1).optional(),
  projectId: z.string().min(1).optional(),
});

const listMeetingsQuery = z.object({
  take: z.coerce.number().int().min(1).max(200).optional(),
  projectId: z.string().min(1).optional(),
});

app.get("/api/meetings", async (req, res) => {
  if (!requireAuth(req, res)) return;
  const query = listMeetingsQuery.safeParse(req.query);
  if (!query.success) return res.status(400).json({ error: query.error.flatten() });

  const take = query.data.take ?? 50;
  const projectId = query.data.projectId;

  const meetings = await prisma.meeting.findMany({
    take,
    where: {
      ...(projectId ? { projectId } : {}),
      project: { members: { some: { userId: req.user.id } } },
    },
    orderBy: [{ startedAt: "desc" }, { id: "desc" }],
    select: {
      id: true,
      title: true,
      startedAt: true,
      endedAt: true,
      updatedAt: true,
      summaryModel: true,
      summaryJson: true,
      projectId: true,
    },
  });

  res.json({
    meetings: meetings.map((m) => ({
      ...m,
      hasSummary: m.summaryJson !== null,
    })),
  });
});

app.post("/api/meetings", async (req, res) => {
  if (!requireAuth(req, res)) return;
  const body = createMeetingBody.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: body.error.flatten() });

  const projectId = body.data.projectId ?? (await ensureDefaultProjectForUser(req.user.id));
  const canAccess = await assertProjectAccess(req.user.id, projectId);
  if (!canAccess) return res.status(403).json({ error: "No access to project" });

  const meeting = await prisma.meeting.create({
    data: { title: body.data.title, projectId, createdById: req.user.id },
  });

  res.status(201).json({ meeting });
});

const addChunkBody = z.object({
  speaker: z.string().min(1).optional(),
  text: z.string().min(1),
  at: z.string().datetime().optional(),
});

app.post("/api/meetings/:id/transcript", async (req, res) => {
  if (!requireAuth(req, res)) return;
  const meetingId = req.params.id;
  const meeting = await getMeetingIfUserCanAccess(req.user.id, meetingId);
  if (!meeting) return res.status(404).json({ error: "Meeting not found" });

  const body = addChunkBody.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: body.error.flatten() });

  const at = body.data.at ? new Date(body.data.at) : new Date();

  await prisma.transcriptChunk.create({
    data: {
      meetingId,
      speaker: body.data.speaker,
      text: body.data.text,
      at,
    },
  });

  await appendTranscriptToMeeting(meetingId, body.data.speaker, body.data.text, at);

  res.status(201).json({ ok: true });
});

app.get("/api/meetings/:id", async (req, res) => {
  if (!requireAuth(req, res)) return;
  const meetingId = req.params.id;
  const meeting = await getMeetingIfUserCanAccess(req.user.id, meetingId);
  if (!meeting) return res.status(404).json({ error: "Meeting not found" });

  res.json({ meeting });
});

const listChunksQuery = z.object({
  take: z.coerce.number().int().min(1).max(2000).optional(),
});

app.get("/api/meetings/:id/chunks", async (req, res) => {
  if (!requireAuth(req, res)) return;
  const meetingId = req.params.id;
  const meeting = await getMeetingIfUserCanAccess(req.user.id, meetingId);
  if (!meeting) return res.status(404).json({ error: "Meeting not found" });

  const query = listChunksQuery.safeParse(req.query);
  if (!query.success) return res.status(400).json({ error: query.error.flatten() });

  const take = query.data.take ?? 2000;

  const chunks = await prisma.transcriptChunk.findMany({
    where: { meetingId },
    take,
    orderBy: [{ at: "asc" }, { id: "asc" }],
  });

  res.json({ chunks });
});

app.post("/api/meetings/:id/finalize", async (req, res) => {
  if (!requireAuth(req, res)) return;
  const meetingId = req.params.id;
  try {
    const meeting = await getMeetingIfUserCanAccess(req.user.id, meetingId);
    if (!meeting) return res.status(404).json({ error: "Meeting not found" });

    const updated = await finalizeMeeting(meetingId);
    res.json({ meeting: updated, summary: updated.summaryJson });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : "Failed to finalize" });
  }
});

const shareByEmailBody = z.object({
  to: z.string().email(),
  subject: z.string().min(1).optional(),
  includeTranscript: z.boolean().optional(),
});

app.post("/api/meetings/:id/share/email", async (req, res) => {
  if (!requireAuth(req, res)) return;
  const meetingId = req.params.id;
  const body = shareByEmailBody.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: body.error.flatten() });

  const meeting = await getMeetingIfUserCanAccess(req.user.id, meetingId);
  if (!meeting) return res.status(404).json({ error: "Meeting not found" });

  const project = await prisma.project.findUnique({
    where: { id: meeting.projectId },
    select: { name: true },
  });

  const chunks = await prisma.transcriptChunk.findMany({
    where: { meetingId },
    orderBy: [{ at: "asc" }, { id: "asc" }],
  });

  try {
    const fileBaseName = buildMeetingNotesFileBaseName({
      projectName: project?.name ?? "Project",
      meetingName: meeting.title ?? meeting.id,
      createdAt: meeting.createdAt,
    });

    const subject = body.data.subject ?? fileBaseName;
    const includeTranscript = body.data.includeTranscript ?? true;
    const summaryText = formatSummaryDoc({ meeting });
    const transcriptText = formatTranscriptDoc({ meeting, chunks });

    const to = body.data.to.trim().toLowerCase();
    const isTeamsChannelEmail = /@thread\.tacv2$/i.test(to);

    const summaryAttachment = {
      filename: `${fileBaseName} - Summary.txt`,
      content: summaryText,
      contentType: "text/plain; charset=utf-8",
    };
    const transcriptAttachment = {
      filename: `${fileBaseName} - Transcript.txt`,
      content: transcriptText,
      contentType: "text/plain; charset=utf-8",
    };

    if (includeTranscript && isTeamsChannelEmail) {
      await sendEmail({
        to,
        subject: `${subject} - Summary`,
        text: `Meeting summary attached: ${summaryAttachment.filename}`,
        attachments: [summaryAttachment],
      });
      await sendEmail({
        to,
        subject: `${subject} - Transcript`,
        text: `Meeting transcript attached: ${transcriptAttachment.filename}`,
        attachments: [transcriptAttachment],
      });
    } else {
      const attachments: Array<{ filename: string; content: string; contentType?: string }> = [summaryAttachment];
      if (includeTranscript) attachments.push(transcriptAttachment);

      await sendEmail({
        to,
        subject,
        text: `Meeting notes attached: ${attachments.map((a) => a.filename).join(", ")}`,
        attachments,
      });
    }
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : "Failed to send email" });
  }
});

const botJoinBody = z.object({
  meetUrl: z.string().url(),
  title: z.string().min(1).optional(),
  meetingId: z.string().min(1).optional(),
});

app.post("/api/bot/join", async (req, res) => {
  if (!requireAuth(req, res)) return;
  const botManager = await getBotManager();
  if (!botManager) return res.status(501).json({ error: "Bot is disabled on this deployment" });
  const body = botJoinBody.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: body.error.flatten() });

  const meetingId =
    body.data.meetingId ??
    (
      await prisma.meeting.create({
        data: {
          title: body.data.title,
          projectId: await ensureDefaultProjectForUser(req.user.id),
          createdById: req.user.id,
        },
        select: { id: true },
      })
    ).id;

  const meeting = await getMeetingIfUserCanAccess(req.user.id, meetingId);
  if (!meeting) return res.status(404).json({ error: "Meeting not found" });

  const session = await botManager.start({ meetingId, meetUrl: body.data.meetUrl });
  res.status(201).json({ session, meetingId });
});

app.post("/api/bot/:sessionId/stop", async (req, res) => {
  if (!requireAuth(req, res)) return;
  const botManager = await getBotManager();
  if (!botManager) return res.status(501).json({ error: "Bot is disabled on this deployment" });
  const sessionId = req.params.sessionId;
  const session = await botManager.stop(sessionId);
  if (!session) return res.status(404).json({ error: "Session not found" });
  res.json({ session });
});

app.get("/api/bot/sessions", async (req, res) => {
  if (!requireAuth(req, res)) return;
  const botManager = await getBotManager();
  if (!botManager) return res.status(501).json({ error: "Bot is disabled on this deployment" });
  res.json({ sessions: botManager.listSessions() });
});

export { app };

if (!isLambda) {
  const httpServer = app.listen(port, () => {
    console.log(`server listening on http://localhost:${port}`);
  });

  const wss = new WebSocketServer({ server: httpServer, path: "/ws" });

const wsMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("transcript_chunk"),
    meetingId: z.string().min(1),
    speaker: z.string().min(1).optional(),
    text: z.string().min(1),
    at: z.string().datetime().optional(),
  }),
]);

  wss.on("connection", (socket) => {
    socket.on("message", async (data) => {
      try {
        const parsed = wsMessageSchema.parse(JSON.parse(data.toString("utf8")));
        if (parsed.type === "transcript_chunk") {
          const at = parsed.at ? new Date(parsed.at) : new Date();

          await prisma.transcriptChunk.create({
            data: {
              meetingId: parsed.meetingId,
              speaker: parsed.speaker,
              text: parsed.text,
              at,
            },
          });

          await appendTranscriptToMeeting(parsed.meetingId, parsed.speaker, parsed.text, at);

          socket.send(JSON.stringify({ type: "ack", ok: true }));
        }
      } catch (err) {
        socket.send(
          JSON.stringify({
            type: "error",
            message: err instanceof Error ? err.message : "Unknown error",
          }),
        );
      }
    });
  });
}

function formatChunkForTranscript(speaker: string | undefined, text: string, at: Date) {
  const time = at.toISOString();
  const label = speaker ? `${speaker}` : "Speaker";
  return `[${time}] ${label}: ${text}\n`;
}

async function appendTranscriptToMeeting(meetingId: string, speaker: string | undefined, text: string, at: Date) {
  const line = formatChunkForTranscript(speaker, text, at);

  await prisma.$transaction(async (tx) => {
    const meeting = await tx.meeting.findUnique({
      where: { id: meetingId },
      select: { transcriptText: true },
    });

    if (!meeting) throw new Error("Meeting not found");

    await tx.meeting.update({
      where: { id: meetingId },
      data: { transcriptText: meeting.transcriptText + line },
    });
  });
}

function buildMeetingSummaryPrompt(transcript: string) {
  return [
    "You are an assistant that turns meeting transcripts into structured notes.",
    "Return ONLY valid JSON matching this schema:",
    "{",
    '  "meetingTitle": string,',
    '  "executiveSummary": string,',
    '  "decisionsMade": string[],',
    '  "actionItems": { "assignee": string, "task": string, "deadline"?: string }[]',
    "}",
    "Rules:",
    "- Do not wrap JSON in markdown.",
    "- If transcript is unclear, leave fields empty rather than hallucinating names/dates.",
    '- The "executiveSummary" must be an OVERALL meeting summary written as bullet points (each line starts with "- ").',
    '- The "decisionsMade" array must be grouped by topic/feature using this exact format for each string: "[Topic] <point>".',
    "- For each topic, include one summary point first, then discussion points. Example:",
    '- "[Auth] Summary: Decided to use Google OAuth as the primary login method."', 
    '- "[Auth] Discussion: Need to handle Workspace accounts and personal accounts."', 
    '- "[Billing] Summary: Agreed on Stripe with 14-day trial."', 
    '- "[Billing] Discussion: Confirm invoicing requirements for EU customers."', 
    "- The actionItems list should be complete and specific, and multiple action items may share the same assignee.",
    "- Use assignee names exactly as seen in transcript when possible; if unknown, set assignee to an empty string.",
    "",
    "Transcript:",
    transcript,
  ].join("\n");
}

async function finalizeMeeting(meetingId: string) {
  const meeting = await prisma.meeting.findUnique({ where: { id: meetingId } });
  if (!meeting) throw new Error("Meeting not found");

  const prompt = buildMeetingSummaryPrompt(meeting.transcriptText);
  const result = await summarizeWithOllama(prompt);

  return prisma.meeting.update({
    where: { id: meetingId },
    data: {
      endedAt: new Date(),
      summaryJson: result.parsedJson ?? { rawText: result.rawText },
      summaryModel: result.model,
    },
  });
}

async function summarizeWithOllama(prompt: string): Promise<{ rawText: string; parsedJson: unknown | null; model: string }> {
  if (!env.OLLAMA_API_KEY) {
    return {
      rawText:
        '{"meetingTitle":"","executiveSummary":"Missing OLLAMA_API_KEY on server.","decisionsMade":[],"actionItems":[]}',
      parsedJson: {
        meetingTitle: "",
        executiveSummary: "Missing OLLAMA_API_KEY on server.",
        decisionsMade: [],
        actionItems: [],
      },
      model: ollamaModel,
    };
  }

  const response = await fetch(`${ollamaHost}/api/chat`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.OLLAMA_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: ollamaModel,
      stream: false,
      messages: [
        { role: "system", content: "You are a precise JSON generator." },
        { role: "user", content: prompt },
      ],
    }),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Ollama request failed: ${response.status} ${text}`);
  }

  const data: unknown = await response.json();
  const messageContent = z
    .object({
      message: z.object({ content: z.string() }),
    })
    .parse(data).message.content;

  const cleaned = messageContent.trim();
  const parsedJson = safeJsonParse(cleaned);

  return { rawText: cleaned, parsedJson, model: ollamaModel };
}

function safeJsonParse(input: string): unknown | null {
  try {
    return JSON.parse(input);
  } catch {
    return null;
  }
}

function formatSummaryDoc(args: {
  meeting: {
    id: string;
    title: string | null;
    startedAt: Date;
    endedAt: Date | null;
    summaryJson: unknown | null;
    summaryModel: string | null;
  };
}) {
  const summary = parseMeetingSummary(args.meeting.summaryJson);

  const lines: string[] = [];
  lines.push(args.meeting.title ?? "Meeting Summary");
  lines.push("");
  lines.push(`Meeting ID: ${args.meeting.id}`);
  lines.push(`Started: ${args.meeting.startedAt.toISOString()}`);
  lines.push(`Ended: ${args.meeting.endedAt ? args.meeting.endedAt.toISOString() : "—"}`);
  lines.push(`Model: ${args.meeting.summaryModel ?? "—"}`);
  lines.push("");

  if (summary) {
    lines.push("Overall Summary");
    lines.push(summary.executiveSummary || "—");
    lines.push("");

    lines.push("Summary By Topic");
    if (summary.decisionsMade.length) {
      const groups = groupTopicPoints(summary.decisionsMade);
      for (const g of groups) {
        lines.push("");
        lines.push(g.topic);
        const split = splitTopicPointsServer(g.points);

        lines.push("Summary");
        if (split.summary.length) {
          for (const p of split.summary) lines.push(`- ${p}`);
        } else {
          lines.push("—");
        }
        lines.push("");

        lines.push("Discussion Points");
        if (split.discussion.length) {
          for (const p of split.discussion) lines.push(`- ${p}`);
        } else {
          lines.push("—");
        }

        if (split.other.length) {
          lines.push("");
          lines.push("Other");
          for (const p of split.other) lines.push(`- ${p}`);
        }
      }
      lines.push("");
    } else {
      lines.push("—");
      lines.push("");
    }

    lines.push("Action Items (by member)");
    if (summary.actionItems.length) {
      const byAssignee = groupActionItemsByAssignee(summary.actionItems);
      for (const g of byAssignee) {
        lines.push("");
        lines.push(g.assignee);
        for (const item of g.items) {
          lines.push(`- ${item.task}${item.deadline ? ` (deadline: ${item.deadline})` : ""}`);
        }
      }
      lines.push("");
    } else {
      lines.push("—");
      lines.push("");
    }
  } else if (args.meeting.summaryJson) {
    lines.push("Summary (raw JSON)");
    lines.push(JSON.stringify(args.meeting.summaryJson, null, 2));
    lines.push("");
  }

  return clampText(lines.join("\n"));
}

function groupTopicPoints(decisionsMade: string[]) {
  const groups = new Map<string, string[]>();
  for (const raw of decisionsMade) {
    const s = raw.trim();
    if (!s) continue;
    const { topic, point } = extractTopicAndPointServer(s);
    const safeTopic = topic || "General";
    if (!groups.has(safeTopic)) groups.set(safeTopic, []);
    groups.get(safeTopic)!.push(point);
  }
  return Array.from(groups.entries()).map(([topic, points]) => ({ topic, points }));
}

function extractTopicAndPointServer(input: string): { topic: string; point: string } {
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

function groupActionItemsByAssignee(actionItems: { assignee: string; task: string; deadline?: string }[]) {
  const groups = new Map<string, { assignee: string; items: { task: string; deadline?: string }[] }>();
  for (const a of actionItems) {
    const key = (a.assignee || "Unassigned").trim() || "Unassigned";
    if (!groups.has(key)) groups.set(key, { assignee: key, items: [] });
    groups.get(key)!.items.push({ task: a.task || "—", deadline: a.deadline });
  }
  return Array.from(groups.values());
}

function splitTopicPointsServer(points: string[]): { summary: string[]; discussion: string[]; other: string[] } {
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

function formatTranscriptDoc(args: {
  meeting: { id: string; title: string | null; transcriptText: string; startedAt: Date };
  chunks: Array<{ speaker: string | null; text: string; at: Date }>;
}) {
  const lines: string[] = [];
  lines.push(args.meeting.title ?? "Meeting Transcript");
  lines.push("");
  lines.push(`Meeting ID: ${args.meeting.id}`);
  lines.push(`Started: ${args.meeting.startedAt.toISOString()}`);
  lines.push("");

  if (args.chunks.length) {
    for (const c of args.chunks) {
      lines.push(`[${c.at.toISOString()}] ${(c.speaker ?? "Speaker").trim()}: ${c.text}`);
    }
  } else if (args.meeting.transcriptText) {
    lines.push(args.meeting.transcriptText);
  } else {
    lines.push("—");
  }

  lines.push("");
  return clampText(lines.join("\n"));
}

function clampText(input: string) {
  const max = 120_000;
  if (input.length <= max) return input;
  return `${input.slice(0, max)}\n\n[Truncated due to length]\n`;
}

function parseMeetingSummary(input: unknown): null | {
  meetingTitle: string;
  executiveSummary: string;
  decisionsMade: string[];
  actionItems: { assignee: string; task: string; deadline?: string }[];
} {
  if (!input || typeof input !== "object") return null;
  const obj = input as Record<string, unknown>;

  const meetingTitle = typeof obj.meetingTitle === "string" ? obj.meetingTitle : "";
  const executiveSummary = typeof obj.executiveSummary === "string" ? obj.executiveSummary : "";
  const decisionsMade = Array.isArray(obj.decisionsMade) ? obj.decisionsMade.filter((x) => typeof x === "string") : [];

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

  if (!("meetingTitle" in obj) && !("executiveSummary" in obj) && !("decisionsMade" in obj) && !("actionItems" in obj)) return null;

  return { meetingTitle, executiveSummary, decisionsMade, actionItems };
}

function buildMeetingNotesFileBaseName(args: { projectName: string; meetingName: string; createdAt: Date }) {
  const date = args.createdAt.toISOString().slice(0, 10);
  const safeProject = sanitizeFileNamePart(args.projectName);
  const safeMeeting = sanitizeFileNamePart(args.meetingName);
  return `${safeProject} - ${safeMeeting} - ${date}`.slice(0, 140).trim();
}

function sanitizeFileNamePart(input: string) {
  return input
    .replace(/[\r\n\t]/g, " ")
    .replace(/[\/\\:*?"<>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
}

async function sendEmail(args: {
  to: string;
  subject: string;
  text: string;
  attachments?: Array<{ filename: string; content: string; contentType?: string }>;
}) {
  if (!env.SMTP_HOST || !env.SMTP_FROM) throw new Error("Missing SMTP configuration (SMTP_HOST / SMTP_FROM)");

  const port = env.SMTP_PORT ? Number(env.SMTP_PORT) : 587;
  const secure = env.SMTP_SECURE ? ["1", "true", "yes"].includes(env.SMTP_SECURE.toLowerCase()) : port === 465;

  const transporter = nodemailer.createTransport({
    host: env.SMTP_HOST,
    port,
    secure,
    auth: env.SMTP_USER && env.SMTP_PASS ? { user: env.SMTP_USER, pass: env.SMTP_PASS } : undefined,
  });

  await transporter.sendMail({
    from: env.SMTP_FROM,
    to: args.to,
    subject: args.subject,
    text: args.text,
    attachments: args.attachments,
  });
}

process.on("SIGINT", async () => {
  await prisma.$disconnect();
  process.exit(0);
});

process.on("SIGTERM", async () => {
  await prisma.$disconnect();
  process.exit(0);
});

function createPgPool(databaseUrl: string, rejectUnauthorized: boolean) {
  const url = new URL(databaseUrl);
  const connectionString = url.toString();

  const needsSsl =
    url.searchParams.get("sslmode") === "require" ||
    url.hostname.endsWith("supabase.co") ||
    (url.hostname !== "localhost" && url.hostname !== "127.0.0.1");

  return new Pool({
    connectionString,
    ...(needsSsl ? { ssl: { rejectUnauthorized } } : {}),
    connectionTimeoutMillis: 20_000,
  });
}
