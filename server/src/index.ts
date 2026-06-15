import "dotenv/config";
import cors from "cors";
import express from "express";
import morgan from "morgan";
import { WebSocketServer } from "ws";
import { z } from "zod";
import { PrismaPg } from "@prisma/adapter-pg";
import { Prisma, PrismaClient } from "../generated/prisma/client";
import { Pool } from "pg";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import nodemailer from "nodemailer";
import {
  Document,
  HeadingLevel,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
  type FileChild,
} from "docx";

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
const allowedCorsOrigins = buildAllowedCorsOrigins(env.CORS_ORIGIN);
const ollamaHost = (env.OLLAMA_HOST ?? "https://ollama.com").replace(/\/$/, "");
const ollamaModel = env.OLLAMA_MODEL ?? "gpt-oss:120b";

const botEnabled = !isLambda && (env.ENABLE_BOT ? !["0", "false", "no"].includes(env.ENABLE_BOT.toLowerCase()) : true);

type AuthedUser = { id: string; email: string };
type AuthedRequest = express.Request & { user: AuthedUser };
const confirmPasswordBody = z.object({
  password: z.string().min(1),
});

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

async function verifyUserPassword(userId: string, password: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { passwordHash: true },
  });
  if (!user) return false;
  return bcrypt.compare(password, user.passwordHash);
}

async function isProjectOwner(userId: string, projectId: string) {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { ownerId: true },
  });
  if (!project) return false;
  return project.ownerId === userId;
}

async function getMeetingDeleteAccess(userId: string, meetingId: string) {
  const meeting = await prisma.meeting.findUnique({
    where: { id: meetingId },
    select: {
      id: true,
      createdById: true,
      projectId: true,
      project: { select: { ownerId: true } },
    },
  });
  if (!meeting) return null;
  const canAccess = await assertProjectAccess(userId, meeting.projectId);
  if (!canAccess) return null;
  return {
    meetingId: meeting.id,
    canDelete: meeting.createdById === userId || meeting.project.ownerId === userId,
  };
}

async function getFeatureDocumentIfUserCanAccess(userId: string, documentId: string) {
  const document = await prisma.featureDocument.findUnique({
    where: { id: documentId },
    select: {
      id: true,
      projectId: true,
      createdById: true,
      title: true,
      prompt: true,
      documentText: true,
      model: true,
      sourceMeetingIds: true,
      createdAt: true,
      updatedAt: true,
      project: {
        select: {
          ownerId: true,
          name: true,
          slackChannelEmail: true,
          teamsChannelEmail: true,
        },
      },
    },
  });
  if (!document) return null;
  const canAccess = await assertProjectAccess(userId, document.projectId);
  if (!canAccess) return null;
  return document;
}

async function getFeatureDocumentDeleteAccess(userId: string, documentId: string) {
  const document = await prisma.featureDocument.findUnique({
    where: { id: documentId },
    select: {
      id: true,
      createdById: true,
      projectId: true,
      project: { select: { ownerId: true } },
    },
  });
  if (!document) return null;
  const canAccess = await assertProjectAccess(userId, document.projectId);
  if (!canAccess) return null;
  return {
    documentId: document.id,
    canDelete: document.createdById === userId || document.project.ownerId === userId,
  };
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
app.use(
  cors({
    origin(origin, callback) {
      if (!origin) return callback(null, true);
      const normalized = normalizeOrigin(origin);
      if (allowedCorsOrigins.has(normalized)) return callback(null, true);
      return callback(new Error(`Origin not allowed by CORS: ${origin}`));
    },
    credentials: true,
  }),
);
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

app.delete("/api/projects/:id", async (req, res) => {
  if (!requireAuth(req, res)) return;
  const projectId = req.params.id;
  const canAccess = await assertProjectAccess(req.user.id, projectId);
  if (!canAccess) return res.status(404).json({ error: "Project not found" });
  const owner = await isProjectOwner(req.user.id, projectId);
  if (!owner) return res.status(403).json({ error: "Only the project owner can delete the project" });

  const body = confirmPasswordBody.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: body.error.flatten() });
  const passwordOk = await verifyUserPassword(req.user.id, body.data.password);
  if (!passwordOk) return res.status(401).json({ error: "Invalid password" });

  await prisma.project.delete({ where: { id: projectId } });
  res.json({ ok: true });
});

app.get("/api/projects", async (req, res) => {
  if (!requireAuth(req, res)) return;
  const projects = await prisma.project.findMany({
    where: { members: { some: { userId: req.user.id } } },
    orderBy: { updatedAt: "desc" },
  });
  res.json({ projects });
});

const createFeatureDocumentBody = z.object({
  prompt: z.string().min(5),
  maxMeetings: z.coerce.number().int().min(1).max(20).optional(),
});

const createMultiProjectFeatureDocumentBody = z.object({
  projectIds: z.array(z.string().min(1)).min(1).max(2),
  prompt: z.string().min(5),
  maxMeetings: z.coerce.number().int().min(1).max(20).optional(),
});

const saveFeatureDocumentBody = z.object({
  title: z.string().min(1).optional(),
  prompt: z.string().min(5),
  document: z.string().min(10),
  model: z.string().min(1).optional(),
  sourceMeetingIds: z.array(z.string().min(1)).max(50).optional(),
});

const sendFeatureDocumentBody = z.object({
  target: z.enum(["slack", "teams"]),
  title: z.string().min(1).optional(),
  document: z.string().min(10),
});

const sendSavedFeatureDocumentBody = z.object({
  target: z.enum(["slack", "teams"]),
});

app.post("/api/projects/:id/feature-document", async (req, res) => {
  if (!requireAuth(req, res)) return;
  const projectId = req.params.id;
  const canAccess = await assertProjectAccess(req.user.id, projectId);
  if (!canAccess) return res.status(404).json({ error: "Project not found" });

  const body = createFeatureDocumentBody.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: body.error.flatten() });

  try {
    const result = await generateFeatureDocumentForProjects({
      userId: req.user.id,
      projectIds: [projectId],
      userPrompt: body.data.prompt,
      maxMeetings: body.data.maxMeetings ?? 8,
    });
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : "Failed to generate feature document" });
  }
});

app.post("/api/feature-documents/generate", async (req, res) => {
  if (!requireAuth(req, res)) return;
  const body = createMultiProjectFeatureDocumentBody.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: body.error.flatten() });

  try {
    const result = await generateFeatureDocumentForProjects({
      userId: req.user.id,
      projectIds: body.data.projectIds,
      userPrompt: body.data.prompt,
      maxMeetings: body.data.maxMeetings ?? 8,
    });
    res.json(result);
  } catch (e) {
    const message = e instanceof Error ? e.message : "Failed to generate feature document";
    if (message === "Project not found") return res.status(404).json({ error: message });
    if (message === "No finalized meetings found for the selected projects yet") return res.status(400).json({ error: message });
    res.status(500).json({ error: message });
  }
});

app.get("/api/projects/:id/feature-documents", async (req, res) => {
  if (!requireAuth(req, res)) return;
  const projectId = req.params.id;
  const canAccess = await assertProjectAccess(req.user.id, projectId);
  if (!canAccess) return res.status(404).json({ error: "Project not found" });

  const documents = await prisma.featureDocument.findMany({
    where: { projectId },
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
    select: {
      id: true,
      title: true,
      prompt: true,
      model: true,
      sourceMeetingIds: true,
      createdAt: true,
      updatedAt: true,
    },
  });

  res.json({ documents });
});

app.post("/api/projects/:id/feature-documents", async (req, res) => {
  if (!requireAuth(req, res)) return;
  const projectId = req.params.id;
  const canAccess = await assertProjectAccess(req.user.id, projectId);
  if (!canAccess) return res.status(404).json({ error: "Project not found" });

  const body = saveFeatureDocumentBody.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: body.error.flatten() });

  const title = body.data.title?.trim() || deriveFeatureDocumentTitle(body.data.prompt, body.data.document);
  const document = await prisma.featureDocument.create({
    data: {
      projectId,
      createdById: req.user.id,
      title,
      prompt: body.data.prompt.trim(),
      documentText: body.data.document.trim(),
      model: body.data.model?.trim() || null,
      sourceMeetingIds: body.data.sourceMeetingIds ?? [],
    },
    select: {
      id: true,
      title: true,
      prompt: true,
      documentText: true,
      model: true,
      sourceMeetingIds: true,
      createdAt: true,
      updatedAt: true,
    },
  });

  res.status(201).json({ document });
});

app.post("/api/projects/:id/feature-documents/send", async (req, res) => {
  if (!requireAuth(req, res)) return;
  const projectId = req.params.id;
  const canAccess = await assertProjectAccess(req.user.id, projectId);
  if (!canAccess) return res.status(404).json({ error: "Project not found" });

  const body = sendFeatureDocumentBody.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: body.error.flatten() });

  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { name: true, slackChannelEmail: true, teamsChannelEmail: true },
  });
  if (!project) return res.status(404).json({ error: "Project not found" });

  const to =
    body.data.target === "slack" ? project.slackChannelEmail?.trim().toLowerCase() : project.teamsChannelEmail?.trim().toLowerCase();
  if (!to) {
    return res.status(400).json({
      error: body.data.target === "slack" ? "Slack channel email is not configured for this project" : "Teams channel email is not configured for this project",
    });
  }

  const title = body.data.title?.trim() || deriveFeatureDocumentTitle("", body.data.document);
  const fileBaseName = buildFeatureDocumentFileBaseName({
    projectName: project.name,
    documentTitle: title,
    createdAt: new Date(),
  });

  try {
    const docxBuffer = await buildFeatureDocumentDocx({
      projectName: project.name,
      title,
      prompt: "",
      documentText: body.data.document.trim(),
      createdAt: new Date(),
    });
    await sendEmail({
      to,
      subject: `${project.name} - ${title}`,
      text: `Feature review document attached: ${fileBaseName}.docx`,
      attachments: [
        {
          filename: `${fileBaseName}.docx`,
          content: docxBuffer,
          contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        },
      ],
    });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : "Failed to send feature document" });
  }
});

app.get("/api/feature-documents/:id", async (req, res) => {
  if (!requireAuth(req, res)) return;
  const document = await getFeatureDocumentIfUserCanAccess(req.user.id, req.params.id);
  if (!document) return res.status(404).json({ error: "Feature document not found" });

  const sourceMeetings = document.sourceMeetingIds.length
    ? await prisma.meeting.findMany({
        where: {
          id: { in: document.sourceMeetingIds },
          project: { members: { some: { userId: req.user.id } } },
        },
        select: {
          id: true,
          projectId: true,
          title: true,
          endedAt: true,
          updatedAt: true,
          project: {
            select: {
              name: true,
            },
          },
        },
      })
    : [];

  const sourceMeetingsById = new Map<string, (typeof sourceMeetings)[number]>(sourceMeetings.map((meeting) => [meeting.id, meeting]));

  res.json({
    document: {
      id: document.id,
      projectId: document.projectId,
      projectName: document.project.name,
      title: document.title,
      prompt: document.prompt,
      documentText: document.documentText,
      model: document.model,
      sourceMeetingIds: document.sourceMeetingIds,
      createdAt: document.createdAt,
      updatedAt: document.updatedAt,
      sourceMeetings: document.sourceMeetingIds
        .map((meetingId: string) => sourceMeetingsById.get(meetingId))
        .filter((meeting): meeting is (typeof sourceMeetings)[number] => Boolean(meeting))
        .map((meeting) => ({
          id: meeting.id,
          projectId: meeting.projectId,
          projectName: meeting.project.name,
          title: meeting.title,
          endedAt: meeting.endedAt,
          updatedAt: meeting.updatedAt,
        })),
    },
  });
});

app.get("/api/feature-documents/:id/download-docx", async (req, res) => {
  if (!requireAuth(req, res)) return;
  const document = await getFeatureDocumentIfUserCanAccess(req.user.id, req.params.id);
  if (!document) return res.status(404).json({ error: "Feature document not found" });

  const fileBaseName = buildFeatureDocumentFileBaseName({
    projectName: document.project.name,
    documentTitle: document.title,
    createdAt: document.createdAt,
  });

  try {
    const docxBuffer = await buildFeatureDocumentDocx({
      projectName: document.project.name,
      title: document.title,
      prompt: document.prompt,
      documentText: document.documentText,
      model: document.model,
      createdAt: document.createdAt,
    });

    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    res.setHeader("Content-Disposition", `attachment; filename="${fileBaseName}.docx"`);
    res.send(docxBuffer);
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : "Failed to download feature document" });
  }
});

app.post("/api/feature-documents/:id/send", async (req, res) => {
  if (!requireAuth(req, res)) return;
  const body = sendSavedFeatureDocumentBody.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: body.error.flatten() });

  const document = await getFeatureDocumentIfUserCanAccess(req.user.id, req.params.id);
  if (!document) return res.status(404).json({ error: "Feature document not found" });

  const to =
    body.data.target === "slack"
      ? document.project.slackChannelEmail?.trim().toLowerCase()
      : document.project.teamsChannelEmail?.trim().toLowerCase();
  if (!to) {
    return res.status(400).json({
      error:
        body.data.target === "slack"
          ? "Slack channel email is not configured for this project"
          : "Teams channel email is not configured for this project",
    });
  }

  const fileBaseName = buildFeatureDocumentFileBaseName({
    projectName: document.project.name,
    documentTitle: document.title,
    createdAt: document.createdAt,
  });

  try {
    const docxBuffer = await buildFeatureDocumentDocx({
      projectName: document.project.name,
      title: document.title,
      prompt: document.prompt,
      documentText: document.documentText,
      model: document.model,
      createdAt: document.createdAt,
    });
    await sendEmail({
      to,
      subject: `${document.project.name} - ${document.title}`,
      text: `Feature review document attached: ${fileBaseName}.docx`,
      attachments: [
        {
          filename: `${fileBaseName}.docx`,
          content: docxBuffer,
          contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        },
      ],
    });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : "Failed to send feature document" });
  }
});

app.delete("/api/feature-documents/:id", async (req, res) => {
  if (!requireAuth(req, res)) return;
  const access = await getFeatureDocumentDeleteAccess(req.user.id, req.params.id);
  if (!access) return res.status(404).json({ error: "Feature document not found" });
  if (!access.canDelete) {
    return res.status(403).json({ error: "Only the document creator or project owner can delete the feature document" });
  }

  await prisma.featureDocument.delete({ where: { id: req.params.id } });
  res.json({ ok: true });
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

app.delete("/api/meetings/:id", async (req, res) => {
  if (!requireAuth(req, res)) return;
  const access = await getMeetingDeleteAccess(req.user.id, req.params.id);
  if (!access) return res.status(404).json({ error: "Meeting not found" });
  if (!access.canDelete) {
    return res.status(403).json({ error: "Only the meeting creator or project owner can delete the meeting" });
  }

  const body = confirmPasswordBody.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: body.error.flatten() });
  const passwordOk = await verifyUserPassword(req.user.id, body.data.password);
  if (!passwordOk) return res.status(401).json({ error: "Invalid password" });

  await prisma.meeting.delete({ where: { id: req.params.id } });
  res.json({ ok: true });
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
    const summaryDocx = await buildMeetingSummaryDocx({
      projectName: project?.name ?? "Project",
      meeting,
    });
    const transcriptDocx = await buildTranscriptDocx({
      projectName: project?.name ?? "Project",
      meeting,
      chunks,
    });

    const to = body.data.to.trim().toLowerCase();
    const isTeamsChannelEmail = /@thread\.tacv2$/i.test(to);

    const summaryAttachment = {
      filename: `${fileBaseName} - Summary.docx`,
      content: summaryDocx,
      contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    };
    const transcriptAttachment = {
      filename: `${fileBaseName} - Transcript.docx`,
      content: transcriptDocx,
      contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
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
      const attachments: Array<{ filename: string; content: Buffer; contentType?: string }> = [summaryAttachment];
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
  const normalizedSummary = normalizeMeetingSummary(result.rawJson) ?? { rawText: result.rawText };
  const topicRows = buildMeetingTopicRows(normalizedSummary);

  return prisma.$transaction(async (tx) => {
    const updated = await tx.meeting.update({
      where: { id: meetingId },
      data: {
        endedAt: new Date(),
        summaryJson: toNullablePrismaJson(normalizedSummary),
        summaryRawJson: toNullablePrismaJson(result.rawJson),
        summaryRawText: result.rawText,
        summaryModel: result.model,
      },
    });

    await tx.meetingTopic.deleteMany({ where: { meetingId } });
    if (topicRows.length) {
      await tx.meetingTopic.createMany({
        data: topicRows.map((row) => ({
          meetingId,
          ...row,
        })),
      });
    }

    return updated;
  });
}

async function summarizeWithOllama(prompt: string): Promise<{ rawText: string; rawJson: unknown | null; model: string }> {
  if (!env.OLLAMA_API_KEY) {
    return {
      rawText:
        '{"meetingTitle":"","executiveSummary":"Missing OLLAMA_API_KEY on server.","decisionsMade":[],"actionItems":[]}',
      rawJson: {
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
  const rawJson = safeJsonParse(cleaned);

  return { rawText: cleaned, rawJson, model: ollamaModel };
}

async function generateTextWithOllama(prompt: string): Promise<{ rawText: string; model: string }> {
  if (!env.OLLAMA_API_KEY) {
    return {
      rawText: "Missing OLLAMA_API_KEY on server.",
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
        { role: "system", content: "You create precise, polished, client-ready product documents." },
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

  return { rawText: messageContent.trim(), model: ollamaModel };
}

async function generateFeatureDocumentForProjects(args: {
  userId: string;
  projectIds: string[];
  userPrompt: string;
  maxMeetings: number;
}) {
  const projectIds = Array.from(new Set(args.projectIds.map((id) => id.trim()).filter(Boolean))).slice(0, 2);
  if (!projectIds.length) throw new Error("Project not found");

  const projects = await prisma.project.findMany({
    where: {
      id: { in: projectIds },
      members: { some: { userId: args.userId } },
    },
    select: { id: true, name: true },
    orderBy: { name: "asc" },
  });

  if (projects.length !== projectIds.length) throw new Error("Project not found");

  const meetings = await prisma.meeting.findMany({
    take: 80,
    where: {
      projectId: { in: projectIds },
      project: { members: { some: { userId: args.userId } } },
      endedAt: { not: null },
      summaryJson: { not: Prisma.AnyNull },
    },
    orderBy: [{ endedAt: "desc" }, { updatedAt: "desc" }, { id: "desc" }],
    select: {
      id: true,
      title: true,
      projectId: true,
      startedAt: true,
      endedAt: true,
      updatedAt: true,
      summaryJson: true,
      summaryModel: true,
      project: {
        select: {
          name: true,
        },
      },
      topics: {
        orderBy: [{ displayTopic: "asc" }, { id: "asc" }],
        select: {
          displayTopic: true,
          normalizedTopic: true,
          summaryPoints: true,
          discussionPoints: true,
          otherPoints: true,
        },
      },
    },
  });

  if (!meetings.length) {
    throw new Error("No finalized meetings found for the selected projects yet");
  }

  const relevantMeetings = selectRelevantMeetingsForFeaturePrompt(meetings, args.userPrompt, args.maxMeetings);
  const prompt = buildFeatureDocumentPrompt({
    projectNames: projects.map((project) => project.name),
    userPrompt: args.userPrompt,
    meetings: relevantMeetings,
  });
  const result = await generateTextWithOllama(prompt);

  return {
    document: result.rawText,
    model: result.model,
    projects,
    meetings: relevantMeetings.map((meeting) => ({
      id: meeting.id,
      projectId: meeting.projectId,
      projectName: meeting.project.name,
      title: meeting.title,
      endedAt: meeting.endedAt,
      updatedAt: meeting.updatedAt,
    })),
  };
}

function safeJsonParse(input: string): unknown | null {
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

function buildMeetingTopicRows(summaryJson: unknown) {
  const summary = parseMeetingSummary(summaryJson);
  if (!summary) return [];
  return groupTopicPoints(summary.decisionsMade).map((group) => {
    const split = splitTopicPointsServer(group.points);
    const displayTopic = group.topic || "General";
    const normalizedTopic = displayTopic.trim().toLowerCase();
    return {
      normalizedTopic: normalizedTopic || "general",
      displayTopic,
      summaryPoints: split.summary,
      discussionPoints: split.discussion,
      otherPoints: split.other,
    };
  });
}

function tokenizeFeaturePrompt(input: string) {
  const stopWords = new Set([
    "about",
    "after",
    "also",
    "and",
    "best",
    "build",
    "client",
    "create",
    "document",
    "feature",
    "features",
    "final",
    "for",
    "from",
    "generate",
    "latest",
    "make",
    "meeting",
    "meetings",
    "notes",
    "please",
    "prompt",
    "project",
    "review",
    "should",
    "summary",
    "that",
    "the",
    "them",
    "these",
    "this",
    "use",
    "with",
  ]);

  return Array.from(
    new Set(
      input
        .toLowerCase()
        .split(/[^a-z0-9]+/i)
        .map((part) => part.trim())
        .filter((part) => part.length >= 3 && !stopWords.has(part)),
    ),
  );
}

function buildFeatureMeetingSearchText(meeting: {
  title: string | null;
  summaryJson: unknown;
  topics: Array<{
    displayTopic: string;
    normalizedTopic: string;
    summaryPoints: string[];
    discussionPoints: string[];
    otherPoints: string[];
  }>;
}) {
  const summary = parseMeetingSummary(meeting.summaryJson);
  return [
    meeting.title ?? "",
    summary?.meetingTitle ?? "",
    summary?.executiveSummary ?? "",
    ...(summary?.decisionsMade ?? []),
    ...(summary?.actionItems.map((item) => `${item.assignee} ${item.task} ${item.deadline ?? ""}`) ?? []),
    ...meeting.topics.flatMap((topic) => [
      topic.displayTopic,
      topic.normalizedTopic,
      ...topic.summaryPoints,
      ...topic.discussionPoints,
      ...topic.otherPoints,
    ]),
  ]
    .join("\n")
    .toLowerCase();
}

function selectRelevantMeetingsForFeaturePrompt(
  meetings: Array<{
    id: string;
    title: string | null;
    projectId: string;
    startedAt: Date;
    endedAt: Date | null;
    updatedAt: Date;
    summaryJson: unknown;
    summaryModel: string | null;
    project: {
      name: string;
    };
    topics: Array<{
      displayTopic: string;
      normalizedTopic: string;
      summaryPoints: string[];
      discussionPoints: string[];
      otherPoints: string[];
    }>;
  }>,
  prompt: string,
  maxMeetings: number,
) {
  const capped = Math.max(1, Math.min(maxMeetings, 20));
  if (meetings.length <= capped) return meetings;

  const promptLower = prompt.trim().toLowerCase();
  const tokens = tokenizeFeaturePrompt(prompt);
  if (!tokens.length) return meetings.slice(0, capped);

  const scored = meetings.map((meeting, index) => {
    const haystack = buildFeatureMeetingSearchText(meeting);
    let keywordHits = 0;
    let score = Math.max(0, 12 - index);

    if (promptLower && haystack.includes(promptLower)) score += 10;

    for (const token of tokens) {
      if (haystack.includes(token)) {
        keywordHits += 1;
        score += 4;
      }
      if (meeting.topics.some((topic) => topic.displayTopic.toLowerCase().includes(token) || topic.normalizedTopic.includes(token))) {
        score += 3;
      }
    }

    return { meeting, keywordHits, score };
  });

  const matched = scored.filter((item) => item.keywordHits > 0);
  if (!matched.length) return meetings.slice(0, capped);

  return matched
    .sort((a, b) => b.score - a.score)
    .slice(0, capped)
    .sort((a, b) => {
      const aEnded = a.meeting.endedAt ? a.meeting.endedAt.getTime() : 0;
      const bEnded = b.meeting.endedAt ? b.meeting.endedAt.getTime() : 0;
      return bEnded - aEnded || b.meeting.updatedAt.getTime() - a.meeting.updatedAt.getTime();
    })
    .map((item) => item.meeting);
}

function buildFeatureDocumentPrompt(args: {
  projectNames: string[];
  userPrompt: string;
  meetings: Array<{
    id: string;
    title: string | null;
    projectId: string;
    startedAt: Date;
    endedAt: Date | null;
    updatedAt: Date;
    summaryJson: unknown;
    summaryModel: string | null;
    project: {
      name: string;
    };
    topics: Array<{
      displayTopic: string;
      normalizedTopic: string;
      summaryPoints: string[];
      discussionPoints: string[];
      otherPoints: string[];
    }>;
  }>;
}) {
  const lines: string[] = [];
  lines.push("You are preparing a polished feature review document for a client.");
  lines.push("Use only the finalized meeting context provided.");
  lines.push("The meetings are ordered newest to oldest.");
  lines.push("If wording or decisions conflict, prefer the newest finalized meeting as the source of truth.");
  lines.push("Older meetings should only be used as supporting history.");
  lines.push("Do not invent facts that are not present in the meeting notes.");
  lines.push('If something is unclear, say "Not confirmed in finalized meeting notes."');
  lines.push("Write a clean, professional Markdown document that a client can review.");
  lines.push("Default structure unless the user prompt asks for a better one:");
  lines.push("1. Title");
  lines.push("2. Executive Summary");
  lines.push("3. Current Agreed Scope / Behavior");
  lines.push("4. Detailed Notes");
  lines.push("5. Open Questions / Risks");
  lines.push("6. Recommended Next Steps");
  lines.push("");
  lines.push(`Projects: ${args.projectNames.join(", ")}`);
  lines.push(`User request: ${args.userPrompt}`);
  lines.push("");
  lines.push("Finalized meeting context (newest first):");
  lines.push("");

  for (const meeting of args.meetings) {
    const summary = parseMeetingSummary(meeting.summaryJson);
    lines.push(`Project: ${meeting.project.name}`);
    lines.push(`Meeting: ${meeting.title ?? "Untitled meeting"}`);
    lines.push(`Meeting ID: ${meeting.id}`);
    lines.push(`Finalized At: ${meeting.endedAt ? meeting.endedAt.toISOString() : "—"}`);
    lines.push(`Updated At: ${meeting.updatedAt.toISOString()}`);
    lines.push(`Summary Model: ${meeting.summaryModel ?? "—"}`);
    lines.push(`Overall Summary: ${summary?.executiveSummary || "—"}`);

    if (meeting.topics.length) {
      lines.push("Topics:");
      for (const topic of meeting.topics) {
        lines.push(`- ${topic.displayTopic}`);
        if (topic.summaryPoints.length) lines.push(`  Summary: ${topic.summaryPoints.join(" | ")}`);
        if (topic.discussionPoints.length) lines.push(`  Discussion: ${topic.discussionPoints.join(" | ")}`);
        if (topic.otherPoints.length) lines.push(`  Other: ${topic.otherPoints.join(" | ")}`);
      }
    } else if (summary?.decisionsMade.length) {
      lines.push("Topic Notes:");
      for (const decision of summary.decisionsMade) lines.push(`- ${decision}`);
    } else {
      lines.push("Topic Notes: —");
    }

    if (summary?.actionItems.length) {
      lines.push("Action Items:");
      for (const item of summary.actionItems) {
        lines.push(`- ${item.assignee || "Unassigned"}: ${item.task}${item.deadline ? ` (deadline: ${item.deadline})` : ""}`);
      }
    } else {
      lines.push("Action Items: —");
    }

    lines.push("");
  }

  return clampText(lines.join("\n"));
}

function deriveFeatureDocumentTitle(prompt: string, documentText: string) {
  const heading = documentText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line && line.replace(/^#+\s*/, "").trim());

  const cleanedHeading = heading?.replace(/^#+\s*/, "").trim();
  if (cleanedHeading) return cleanedHeading.slice(0, 120);

  const cleanedPrompt = prompt.trim();
  if (cleanedPrompt) return cleanedPrompt.slice(0, 120);

  return "Feature Review Document";
}

function buildFeatureDocumentFileBaseName(args: { projectName: string; documentTitle: string; createdAt: Date }) {
  const date = args.createdAt.toISOString().slice(0, 10);
  const safeProject = sanitizeFileNamePart(args.projectName);
  const safeTitle = sanitizeFileNamePart(args.documentTitle);
  return `${safeProject} - ${safeTitle} - ${date}`.slice(0, 140).trim();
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

async function buildMeetingSummaryDocx(args: {
  projectName: string;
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
  const children: FileChild[] = [
    createDocTitle(args.meeting.title ?? "Meeting Summary"),
    ...createDocMeta([
      ["Project", args.projectName],
      ["Meeting ID", args.meeting.id],
      ["Started", formatDocDate(args.meeting.startedAt)],
      ["Ended", formatDocDate(args.meeting.endedAt)],
      ["Model", args.meeting.summaryModel ?? "—"],
    ]),
  ];

  if (summary) {
    children.push(createHeading("Executive Summary", HeadingLevel.HEADING_2));
    children.push(...docParagraphsFromText(summary.executiveSummary || "—"));

    children.push(createHeading("Summary By Topic", HeadingLevel.HEADING_2));
    if (summary.decisionsMade.length) {
      const groups = groupTopicPoints(summary.decisionsMade);
      for (const group of groups) {
        const split = splitTopicPointsServer(group.points);
        children.push(createHeading(group.topic, HeadingLevel.HEADING_3));
        children.push(createHeading("Summary", HeadingLevel.HEADING_4));
        children.push(...docBulletsOrPlaceholder(split.summary));
        children.push(createHeading("Discussion Points", HeadingLevel.HEADING_4));
        children.push(...docBulletsOrPlaceholder(split.discussion));
        if (split.other.length) {
          children.push(createHeading("Other", HeadingLevel.HEADING_4));
          children.push(...docBulletsOrPlaceholder(split.other));
        }
      }
    } else {
      children.push(new Paragraph("—"));
    }

    children.push(createHeading("Action Items", HeadingLevel.HEADING_2));
    children.push(createActionItemsTable(summary.actionItems));
  } else if (args.meeting.summaryJson) {
    children.push(createHeading("Summary (raw JSON)", HeadingLevel.HEADING_2));
    children.push(...docParagraphsFromText(JSON.stringify(args.meeting.summaryJson, null, 2)));
  } else {
    children.push(createHeading("Summary", HeadingLevel.HEADING_2));
    children.push(new Paragraph("—"));
  }

  return buildDocxBuffer(children);
}

async function buildTranscriptDocx(args: {
  projectName: string;
  meeting: { id: string; title: string | null; transcriptText: string; startedAt: Date };
  chunks: Array<{ speaker: string | null; text: string; at: Date }>;
}) {
  const children: FileChild[] = [
    createDocTitle(args.meeting.title ?? "Meeting Transcript"),
    ...createDocMeta([
      ["Project", args.projectName],
      ["Meeting ID", args.meeting.id],
      ["Started", formatDocDate(args.meeting.startedAt)],
    ]),
    createHeading("Transcript", HeadingLevel.HEADING_2),
  ];

  if (args.chunks.length) {
    for (const chunk of args.chunks) {
      children.push(
        new Paragraph({
          children: [
            new TextRun({ text: `[${formatDocDate(chunk.at)}] ${(chunk.speaker ?? "Speaker").trim()}: `, bold: true }),
            new TextRun(chunk.text),
          ],
        }),
      );
    }
  } else if (args.meeting.transcriptText) {
    children.push(...docParagraphsFromText(args.meeting.transcriptText));
  } else {
    children.push(new Paragraph("—"));
  }

  return buildDocxBuffer(children);
}

async function buildFeatureDocumentDocx(args: {
  projectName: string;
  title: string;
  prompt: string;
  documentText: string;
  model?: string | null;
  createdAt: Date;
}) {
  const children: FileChild[] = [
    createDocTitle(args.title || "Feature Review Document"),
    ...createDocMeta([
      ["Project", args.projectName],
      ["Created", formatDocDate(args.createdAt)],
      ["Model", args.model ?? "—"],
    ]),
  ];

  if (args.prompt.trim()) {
    children.push(createHeading("Prompt", HeadingLevel.HEADING_2));
    children.push(...docParagraphsFromText(args.prompt.trim()));
  }

  children.push(createHeading("Document", HeadingLevel.HEADING_2));
  children.push(...docParagraphsFromMarkdownishText(args.documentText));
  return buildDocxBuffer(children);
}

async function buildDocxBuffer(children: FileChild[]) {
  const document = new Document({
    sections: [
      {
        children,
      },
    ],
  });
  return Buffer.from(await Packer.toBuffer(document));
}

function createDocTitle(text: string) {
  return new Paragraph({
    text,
    heading: HeadingLevel.TITLE,
  });
}

function createHeading(text: string, level: (typeof HeadingLevel)[keyof typeof HeadingLevel]) {
  return new Paragraph({
    text,
    heading: level,
  });
}

function createDocMeta(entries: Array<[string, string]>) {
  return entries.map(
    ([label, value]) =>
      new Paragraph({
        children: [new TextRun({ text: `${label}: `, bold: true }), new TextRun(value || "—")],
      }),
  );
}

function docParagraphsFromText(input: string) {
  return clampText(input)
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line, index, all) => line || (index > 0 && all[index - 1]))
    .map((line) => new Paragraph(line || ""));
}

function docBulletsOrPlaceholder(items: string[]) {
  if (!items.length) return [new Paragraph("—")];
  return items.map(
    (item) =>
      new Paragraph({
        text: item,
        bullet: { level: 0 },
      }),
  );
}

function docParagraphsFromMarkdownishText(input: string) {
  const normalized = clampText(input).replaceAll("<br>", "\n").replaceAll("<br/>", "\n").replaceAll("<br />", "\n");
  const lines = normalized.split(/\r?\n/).map((line) => line.trimEnd());

  const children: FileChild[] = [];
  let i = 0;
  while (i < lines.length) {
    const rawLine = lines[i] ?? "";
    const line = rawLine.trim();

    const tableResult = parseMarkdownTable(lines, i);
    if (tableResult) {
      children.push(tableResult.table);
      i = tableResult.nextIndex;
      continue;
    }

    if (!line) {
      children.push(new Paragraph(""));
      i += 1;
      continue;
    }

    if (line.startsWith("### ")) {
      children.push(createHeading(line.slice(4).trim(), HeadingLevel.HEADING_3));
      i += 1;
      continue;
    }
    if (line.startsWith("## ")) {
      children.push(createHeading(line.slice(3).trim(), HeadingLevel.HEADING_2));
      i += 1;
      continue;
    }
    if (line.startsWith("# ")) {
      children.push(createHeading(line.slice(2).trim(), HeadingLevel.HEADING_1));
      i += 1;
      continue;
    }

    if (line.startsWith("- ") || line.startsWith("* ")) {
      children.push(
        new Paragraph({
          bullet: { level: 0 },
          children: parseInlineMarkdownRuns(line.slice(2).trim()),
        }),
      );
      i += 1;
      continue;
    }

    if (/^\d+\.\s+/.test(line)) {
      children.push(
        new Paragraph({
          bullet: { level: 0 },
          children: parseInlineMarkdownRuns(line.replace(/^\d+\.\s+/, "")),
        }),
      );
      i += 1;
      continue;
    }

    children.push(new Paragraph({ children: parseInlineMarkdownRuns(line) }));
    i += 1;
  }

  return children;
}

function createActionItemsTable(actionItems: { assignee: string; task: string; deadline?: string }[]) {
  const rows = [
    new TableRow({
      children: [
        new TableCell({ children: [new Paragraph({ children: [new TextRun({ text: "Assignee", bold: true })] })] }),
        new TableCell({ children: [new Paragraph({ children: [new TextRun({ text: "Task", bold: true })] })] }),
        new TableCell({ children: [new Paragraph({ children: [new TextRun({ text: "Deadline", bold: true })] })] }),
      ],
    }),
    ...(actionItems.length
      ? actionItems.map(
          (item) =>
            new TableRow({
              children: [
                new TableCell({ children: [new Paragraph(item.assignee || "Unassigned")] }),
                new TableCell({ children: [new Paragraph(item.task || "—")] }),
                new TableCell({ children: [new Paragraph(item.deadline || "—")] }),
              ],
            }),
        )
      : [
          new TableRow({
            children: [
              new TableCell({ children: [new Paragraph("Unassigned")] }),
              new TableCell({ children: [new Paragraph("—")] }),
              new TableCell({ children: [new Paragraph("—")] }),
            ],
          }),
        ]),
  ];

  return new Table({
    width: {
      size: 100,
      type: WidthType.PERCENTAGE,
    },
    rows,
  });
}

function formatDocDate(value: Date | null | undefined) {
  return value ? value.toISOString() : "—";
}

function parseInlineMarkdownRuns(input: string) {
  const runs: TextRun[] = [];
  const text = input.replaceAll("<br>", "\n").replaceAll("<br/>", "\n").replaceAll("<br />", "\n");

  let i = 0;
  while (i < text.length) {
    const start = text.indexOf("**", i);
    if (start === -1) {
      const tail = text.slice(i);
      if (tail) runs.push(new TextRun(tail));
      break;
    }

    const before = text.slice(i, start);
    if (before) runs.push(new TextRun(before));

    const end = text.indexOf("**", start + 2);
    if (end === -1) {
      runs.push(new TextRun(text.slice(start)));
      break;
    }

    const boldText = text.slice(start + 2, end);
    if (boldText) runs.push(new TextRun({ text: boldText, bold: true }));
    i = end + 2;
  }

  return runs.length ? runs : [new TextRun("")];
}

function parseMarkdownTable(lines: string[], startIndex: number): null | { table: Table; nextIndex: number } {
  const headerLine = (lines[startIndex] ?? "").trim();
  const separatorLine = (lines[startIndex + 1] ?? "").trim();

  if (!looksLikeTableRow(headerLine) || !looksLikeSeparatorRow(separatorLine)) return null;

  const headerCells = splitTableRow(headerLine);
  if (!headerCells.length) return null;

  const rowLines: string[] = [];
  let i = startIndex + 2;
  while (i < lines.length) {
    const line = (lines[i] ?? "").trim();
    if (!looksLikeTableRow(line)) break;
    rowLines.push(line);
    i += 1;
  }

  const rows: TableRow[] = [];
  rows.push(
    new TableRow({
      children: headerCells.map((cell) => createTableCell(cell, true)),
    }),
  );

  for (const rowLine of rowLines) {
    const cells = splitTableRow(rowLine);
    const padded = headerCells.map((_, index) => cells[index] ?? "");
    rows.push(
      new TableRow({
        children: padded.map((cell) => createTableCell(cell, false)),
      }),
    );
  }

  const table = new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    rows,
  });

  return { table, nextIndex: i };
}

function looksLikeTableRow(line: string) {
  const trimmed = line.trim();
  if (!trimmed.startsWith("|")) return false;
  if (!trimmed.includes("|")) return false;
  return true;
}

function looksLikeSeparatorRow(line: string) {
  const trimmed = line.trim();
  if (!trimmed.startsWith("|")) return false;
  if (!/[=-]/.test(trimmed)) return false;
  return /^[\s|:-]+$/.test(trimmed);
}

function splitTableRow(line: string) {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((part) => part.trim());
}

function createTableCell(cellText: string, isHeader: boolean) {
  const normalized = cellText.replaceAll("<br>", "\n").replaceAll("<br/>", "\n").replaceAll("<br />", "\n");
  const parts = normalized
    .split(/\r?\n/)
    .map((p) => p.trim())
    .filter(Boolean);

  const paragraphs = (parts.length ? parts : ["—"]).map((part) =>
    new Paragraph({
      children: isHeader
        ? [new TextRun({ text: part.replaceAll("**", ""), bold: true })]
        : parseInlineMarkdownRuns(part),
    }),
  );

  return new TableCell({ children: paragraphs });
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
  attachments?: Array<{ filename: string; content: string | Buffer; contentType?: string }>;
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

  const connectionString = url.toString();

  return new Pool({
    connectionString,
    ...(needsSsl ? { ssl: { rejectUnauthorized } } : {}),
    connectionTimeoutMillis: 20_000,
  });
}

function buildAllowedCorsOrigins(raw: string | undefined) {
  const values = (raw ?? "")
    .split(/[,\n]/)
    .map((value) => normalizeOrigin(value))
    .filter(Boolean);

  values.push("http://localhost:3000", "http://127.0.0.1:3000");
  return new Set(values);
}

function normalizeOrigin(value: string) {
  return value.trim().replace(/\/+$/, "");
}
