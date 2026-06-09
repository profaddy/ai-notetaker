import { chromium, type BrowserContext, type Page } from "playwright";
import { z } from "zod";
// #region debug-point meet-bot-kicked-imports
import { readFile } from "node:fs/promises";
// #endregion debug-point meet-bot-kicked-imports

export type MeetBotEnv = {
  headless: boolean;
  userDataDir?: string;
  botName: string;
};

export type MeetBotSession = {
  sessionId: string;
  meetingId: string;
  meetUrl: string;
  status: "starting" | "running" | "stopping" | "ended" | "error";
  startedAt: string;
  endedAt?: string;
  lastError?: string;
};

type Dependencies = {
  env: MeetBotEnv;
  onTranscriptChunk: (args: { meetingId: string; speaker?: string; text: string; at: Date }) => Promise<void>;
  onMeetingEnded: (args: { meetingId: string }) => Promise<void>;
};

export class MeetBotManager {
  private deps: Dependencies;
  private sessions = new Map<string, MeetBotSession>();
  private runners = new Map<string, { stop: () => Promise<void> }>();

  constructor(deps: Dependencies) {
    this.deps = deps;
  }

  listSessions() {
    return Array.from(this.sessions.values()).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  getSession(sessionId: string) {
    return this.sessions.get(sessionId) ?? null;
  }

  async start(args: { meetingId: string; meetUrl: string }) {
    const sessionId = `bot_${Math.random().toString(16).slice(2)}${Date.now().toString(16)}`;
    const session: MeetBotSession = {
      sessionId,
      meetingId: args.meetingId,
      meetUrl: args.meetUrl,
      status: "starting",
      startedAt: new Date().toISOString(),
    };
    this.sessions.set(sessionId, session);

    const runner = await runMeetBot({
      env: this.deps.env,
      meetingId: args.meetingId,
      meetUrl: args.meetUrl,
      onStatus: (status, lastError) => {
        const current = this.sessions.get(sessionId);
        if (!current) return;
        current.status = status;
        current.lastError = lastError ?? current.lastError;
        if (status === "ended" || status === "error") current.endedAt = new Date().toISOString();
      },
      onTranscriptChunk: this.deps.onTranscriptChunk,
      onMeetingEnded: this.deps.onMeetingEnded,
    });

    this.runners.set(sessionId, runner);

    return session;
  }

  async stop(sessionId: string) {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    session.status = "stopping";

    const runner = this.runners.get(sessionId);
    if (runner) await runner.stop();

    session.status = "ended";
    session.endedAt = new Date().toISOString();
    this.runners.delete(sessionId);
    return session;
  }
}

const captionItemSchema = z.object({
  speaker: z.string().optional(),
  text: z.string().min(1),
});

async function runMeetBot(args: {
  env: MeetBotEnv;
  meetingId: string;
  meetUrl: string;
  onStatus: (status: MeetBotSession["status"], lastError?: string) => void;
  onTranscriptChunk: Dependencies["onTranscriptChunk"];
  onMeetingEnded: Dependencies["onMeetingEnded"];
}) {
  let context: BrowserContext | null = null;
  let page: Page | null = null;
  let stopped = false;
  let pollTimer: NodeJS.Timeout | null = null;
  const seen = new Set<string>();

// #region debug-point meet-bot-kicked-config
  const dbg = await createDebugReporter("meet-bot-kicked");
  const screenshotPrefix = `.dbg/meet-bot-kicked-${Date.now().toString(16)}`;
  await dbg.event("bot_run_init", {
    meetingId: args.meetingId,
    meetUrl: args.meetUrl,
    headless: args.env.headless,
    hasUserDataDir: Boolean(args.env.userDataDir),
  });
// #endregion debug-point meet-bot-kicked-config

  const stop = async () => {
    stopped = true;
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
    await page?.close().catch(() => undefined);
    await context?.close().catch(() => undefined);
  };

  const start = async () => {
    try {
      args.onStatus("starting");
// #region debug-point meet-bot-kicked-status
      await dbg.event("status", { status: "starting" });
// #endregion debug-point meet-bot-kicked-status

      if (args.env.userDataDir) {
        context = await chromium.launchPersistentContext(args.env.userDataDir, {
          headless: args.env.headless,
          viewport: { width: 1280, height: 720 },
        });
        page = context.pages()[0] ?? (await context.newPage());
      } else {
        const browser = await chromium.launch({ headless: args.env.headless });
        context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
        page = await context.newPage();
      }

// #region debug-point meet-bot-kicked-page-hooks
      page.on("framenavigated", async (frame) => {
        if (frame.parentFrame()) return;
        await dbg.event("nav", { url: frame.url() });
      });
      page.on("pageerror", async (err) => {
        await dbg.event("pageerror", { message: err.message, name: err.name });
      });
      page.on("console", async (msg) => {
        const type = msg.type();
        if (type === "error" || type === "warning") {
          await dbg.event("console", { type, text: msg.text() });
        }
      });
      page.on("requestfailed", async (req) => {
        const url = req.url();
        if (url.includes("meet.google.com") || url.includes("accounts.google.com")) {
          await dbg.event("requestfailed", { url, failure: req.failure()?.errorText });
        }
      });
      page.on("response", async (res) => {
        const status = res.status();
        if (status >= 400) {
          const url = res.url();
          if (url.includes("meet.google.com") || url.includes("accounts.google.com")) {
            await dbg.event("response", { url, status });
          }
        }
      });
// #endregion debug-point meet-bot-kicked-page-hooks

      await page.goto(args.meetUrl, { waitUntil: "domcontentloaded" });
// #region debug-point meet-bot-kicked-after-goto
      await dbg.event("after_goto", { url: page.url() });
// #endregion debug-point meet-bot-kicked-after-goto
      await page.waitForTimeout(2000);

      await trySetName(page, args.env.botName);
// #region debug-point meet-bot-kicked-after-set-name
      await dbg.event("after_set_name", { url: page.url() });
// #endregion debug-point meet-bot-kicked-after-set-name
      await page.waitForTimeout(500);

      await tryDisableDevices(page);
// #region debug-point meet-bot-kicked-after-disable-devices
      await dbg.event("after_disable_devices", { url: page.url() });
// #endregion debug-point meet-bot-kicked-after-disable-devices
      await page.waitForTimeout(500);

      await tryJoin(page);
// #region debug-point meet-bot-kicked-after-try-join
      await dbg.event("after_try_join", { url: page.url(), joinUi: await detectJoinUi(page) });
      await page.screenshot({ path: `${screenshotPrefix}-after-join.png`, fullPage: true }).catch(() => undefined);
// #endregion debug-point meet-bot-kicked-after-try-join
      await page.waitForTimeout(2000);

      await tryEnableCaptions(page);
// #region debug-point meet-bot-kicked-after-captions
      await dbg.event("after_enable_captions", { url: page.url() });
// #endregion debug-point meet-bot-kicked-after-captions

      args.onStatus("running");
// #region debug-point meet-bot-kicked-status-running
      await dbg.event("status", { status: "running", url: page.url() });
// #endregion debug-point meet-bot-kicked-status-running

      pollTimer = setInterval(async () => {
        if (stopped || !page) return;
        try {
          const ended = await looksLikeMeetingEnded(page);
// #region debug-point meet-bot-kicked-ended-check
          if (ended) {
            await dbg.event("meeting_ended_detected", { url: page.url(), textHit: await detectEndReason(page) });
            await page.screenshot({ path: `${screenshotPrefix}-ended.png`, fullPage: true }).catch(() => undefined);
          }
// #endregion debug-point meet-bot-kicked-ended-check
          if (ended) {
            await args.onMeetingEnded({ meetingId: args.meetingId });
            args.onStatus("ended");
            await stop();
            return;
          }

          const items = await readCaptionItems(page);
// #region debug-point meet-bot-kicked-captions-scan
          await dbg.event("captions_scan", { url: page.url(), items: items.length });
// #endregion debug-point meet-bot-kicked-captions-scan
          for (const item of items) {
            const parsed = captionItemSchema.safeParse(item);
            if (!parsed.success) continue;
            const key = `${parsed.data.speaker ?? ""}::${parsed.data.text}`;
            if (seen.has(key)) continue;
            seen.add(key);

            await args.onTranscriptChunk({
              meetingId: args.meetingId,
              speaker: parsed.data.speaker,
              text: parsed.data.text,
              at: new Date(),
            });
          }
        } catch (e) {
          args.onStatus("error", e instanceof Error ? e.message : "Unknown bot error");
// #region debug-point meet-bot-kicked-poll-error
          await dbg.event("poll_error", { message: e instanceof Error ? e.message : "Unknown bot error", url: page.url() });
// #endregion debug-point meet-bot-kicked-poll-error
          await stop();
        }
      }, 1500);
    } catch (e) {
      args.onStatus("error", e instanceof Error ? e.message : "Unknown bot error");
// #region debug-point meet-bot-kicked-start-error
      await dbg.event("start_error", { message: e instanceof Error ? e.message : "Unknown bot error" });
// #endregion debug-point meet-bot-kicked-start-error
      await stop();
    }
  };

  void start();

  return { stop };
}

async function trySetName(page: Page, name: string) {
  try {
    const input = page.locator('input[aria-label="Your name"], input[type="text"]').first();
    if ((await input.count()) === 0) return;
    await input.fill(name);
  } catch {
    return;
  }
}

async function tryDisableDevices(page: Page) {
  try {
    await page.keyboard.press("Control+E").catch(() => undefined);
    await page.keyboard.press("Control+D").catch(() => undefined);
  } catch {
    return;
  }
}

async function tryJoin(page: Page) {
  const candidates = ["Join now", "Ask to join", "Request to join", "Continue"];
  for (const text of candidates) {
    const button = page.locator(`button:has-text("${text}")`).first();
    if ((await button.count()) > 0) {
      await button.click({ timeout: 2000 }).catch(() => undefined);
      await page.waitForTimeout(1500);
    }
  }
}

async function tryEnableCaptions(page: Page) {
  try {
    await page.keyboard.press("c").catch(() => undefined);
  } catch {
    return;
  }
}

async function looksLikeMeetingEnded(page: Page) {
  const texts = ["You left the meeting", "You've left the meeting", "Return to home screen", "Rejoin"];
  for (const t of texts) {
    const loc = page.locator(`text=${t}`).first();
    if ((await loc.count()) > 0) return true;
  }
  if (!page.url().includes("meet.google.com")) return true;
  return false;
}

async function readCaptionItems(page: Page): Promise<Array<{ speaker?: string; text: string }>> {
  return page.evaluate(() => {
    const results: Array<{ speaker?: string; text: string }> = [];

    const candidates: Element[] = [];
    candidates.push(...Array.from(document.querySelectorAll('[aria-live="polite"]')));
    candidates.push(...Array.from(document.querySelectorAll('[aria-live="assertive"]')));

    for (const el of candidates) {
      const raw = (el as HTMLElement).innerText?.trim();
      if (!raw) continue;

      const lines = raw
        .split("\n")
        .map((l: string) => l.trim())
        .filter(Boolean);
      if (lines.length >= 2) {
        const speaker = lines[0];
        const text = lines.slice(1).join(" ");
        if (text) results.push({ speaker, text });
      } else if (lines.length === 1) {
        results.push({ text: lines[0] });
      }
    }

    return results;
  });
}

// #region debug-point meet-bot-kicked-debug-reporter
async function createDebugReporter(expectedSessionId: string) {
  const filePath = `.dbg/${expectedSessionId}.env`;
  const fromEnv = async () => {
    const url = process.env.DEBUG_SERVER_URL;
    const session = process.env.DEBUG_SESSION_ID;
    if (url && session) return { url, session };
    try {
      const raw = await readFile(filePath, "utf8");
      const kv = Object.fromEntries(
        raw
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean)
          .map((line) => {
            const idx = line.indexOf("=");
            if (idx === -1) return [line, ""];
            return [line.slice(0, idx), line.slice(idx + 1)];
          }),
      );
      const url2 = typeof kv.DEBUG_SERVER_URL === "string" ? kv.DEBUG_SERVER_URL : "";
      const session2 = typeof kv.DEBUG_SESSION_ID === "string" ? kv.DEBUG_SESSION_ID : "";
      if (url2 && session2) return { url: url2, session: session2 };
    } catch {
      return null;
    }
    return null;
  };

  const cfg = await fromEnv();
  const apiUrl = cfg?.url ?? "";
  const sessionId = cfg?.session ?? expectedSessionId;

  return {
    event: async (name: string, data: Record<string, unknown>) => {
      if (!apiUrl) return;
      try {
        await fetch(apiUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            sessionId,
            timestamp: new Date().toISOString(),
            event: name,
            data,
          }),
        });
      } catch {
        return;
      }
    },
  };
}

async function detectJoinUi(page: Page) {
  const candidates = ["Join now", "Ask to join", "Request to join", "Continue"];
  for (const t of candidates) {
    const loc = page.locator(`button:has-text("${t}")`).first();
    if ((await loc.count()) > 0) return t;
  }
  const signIn = page.locator('text=Sign in').first();
  if ((await signIn.count()) > 0) return "Sign in";
  return "unknown";
}

async function detectEndReason(page: Page) {
  const texts = ["You left the meeting", "You've left the meeting", "You can't join this call", "Ask to join", "Sign in"];
  for (const t of texts) {
    const loc = page.locator(`text=${t}`).first();
    if ((await loc.count()) > 0) return t;
  }
  return "unknown";
}
// #endregion debug-point meet-bot-kicked-debug-reporter
