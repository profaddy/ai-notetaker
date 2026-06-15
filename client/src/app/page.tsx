"use client";

import Link from "next/link";
import styles from "./page.module.css";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";

const TOKEN_STORAGE_KEY = "ainotetaker_token";
const TOKEN_CHANGE_EVENT = "ainotetaker_token_change";

function subscribeTokenStore(callback: () => void) {
  if (typeof window === "undefined") return () => {};
  const onChange = () => callback();
  window.addEventListener("storage", onChange);
  window.addEventListener(TOKEN_CHANGE_EVENT, onChange);
  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener(TOKEN_CHANGE_EVENT, onChange);
  };
}

function getTokenSnapshot() {
  if (typeof window === "undefined") return "";
  return localStorage.getItem(TOKEN_STORAGE_KEY) ?? "";
}

type MeetingListItem = {
  id: string;
  title: string | null;
  projectId: string;
  startedAt: string;
  endedAt: string | null;
  updatedAt: string;
  summaryModel: string | null;
  hasSummary: boolean;
};

type Meeting = {
  id: string;
  title: string | null;
  projectId: string;
  createdAt: string;
  startedAt: string;
  endedAt: string | null;
  transcriptText: string;
  summaryJson: unknown | null;
  summaryModel: string | null;
  updatedAt: string;
};

type TranscriptChunk = {
  id: string;
  meetingId: string;
  speaker: string | null;
  text: string;
  at: string;
  createdAt: string;
};

type MeetingSummary = {
  meetingTitle: string;
  executiveSummary: string;
  decisionsMade: string[];
  actionItems: { assignee: string; task: string; deadline?: string }[];
};

type User = { id: string; email: string; name?: string | null };
type Project = { id: string; name: string; updatedAt: string; ownerId: string; slackChannelEmail?: string | null; teamsChannelEmail?: string | null };
type FeatureDocumentMeeting = { id: string; title: string | null; endedAt: string | null; updatedAt: string };
type SavedFeatureDocument = {
  id: string;
  title: string;
  prompt: string;
  model: string | null;
  sourceMeetingIds: string[];
  createdAt: string;
  updatedAt: string;
};

export default function Home() {
  const apiBase = useMemo(() => process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://localhost:4000", []);
  const showIncludeTranscriptOption = false;
  const botUiEnabled = false;

  const token = useSyncExternalStore(subscribeTokenStore, getTokenSnapshot, () => "");
  const [user, setUser] = useState<User | null>(null);
  const [authEmail, setAuthEmail] = useState("");
  const [authPassword, setAuthPassword] = useState("");
  const [authMode, setAuthMode] = useState<"login" | "register">("login");

  const [projects, setProjects] = useState<Project[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string>("");
  const [showProjectSettings, setShowProjectSettings] = useState(false);
  const [newProjectName, setNewProjectName] = useState("");
  const [projectSlackEmail, setProjectSlackEmail] = useState("");
  const [projectTeamsEmail, setProjectTeamsEmail] = useState("");

  const [newTitle, setNewTitle] = useState("Google Meet Demo Meeting");
  const [search, setSearch] = useState("");
  const [selectedMeetingId, setSelectedMeetingId] = useState<string>("");

  const [speaker, setSpeaker] = useState("Speaker");
  const [text, setText] = useState("");

  const [meetings, setMeetings] = useState<MeetingListItem[]>([]);
  const [meeting, setMeeting] = useState<Meeting | null>(null);
  const [chunks, setChunks] = useState<TranscriptChunk[]>([]);
  const [activeTab, setActiveTab] = useState<"transcript" | "summary">("transcript");
  const [showRawSummary, setShowRawSummary] = useState(false);
  const [busy, setBusy] = useState<null | "create" | "send" | "finalize" | "refresh" | "share" | "delete" | "featureDoc" | "saveFeatureDoc">(null);
  const [error, setError] = useState<string>("");
  const [meetUrl, setMeetUrl] = useState("");
  const [botSessionId, setBotSessionId] = useState<string>("");
  const [botStatus, setBotStatus] = useState<string>("");
  const [includeTranscriptInShare, setIncludeTranscriptInShare] = useState(true);
  const [featurePrompt, setFeaturePrompt] = useState("");
  const [featureDocument, setFeatureDocument] = useState("");
  const [featureDocumentModel, setFeatureDocumentModel] = useState("");
  const [featureDocumentMeetings, setFeatureDocumentMeetings] = useState<FeatureDocumentMeeting[]>([]);
  const [featureDocumentCopied, setFeatureDocumentCopied] = useState(false);
  const [featureDocumentSavedId, setFeatureDocumentSavedId] = useState("");
  const [savedFeatureDocuments, setSavedFeatureDocuments] = useState<SavedFeatureDocument[]>([]);

  useEffect(() => {
    if (!token) return;
    void refreshMeAndData();
  }, [token]);

  useEffect(() => {
    if (!token) return;
    void refreshMeetings();
  }, [selectedProjectId]);

  useEffect(() => {
    if (!token) return;
    if (!selectedMeetingId) return;
    void refreshSelected(selectedMeetingId);
  }, [token, selectedMeetingId]);

  useEffect(() => {
    if (!token || !selectedProjectId) {
      setSavedFeatureDocuments([]);
      return;
    }
    void refreshFeatureDocuments(selectedProjectId);
  }, [token, selectedProjectId]);

  function applyToken(nextToken: string) {
    const t = nextToken.trim();
    if (!t) {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
      window.dispatchEvent(new Event(TOKEN_CHANGE_EVENT));
      setUser(null);
      setProjects([]);
      setSelectedProjectId("");
      setShowProjectSettings(false);
      setProjectSlackEmail("");
      setProjectTeamsEmail("");
      setMeetings([]);
      clearSelectedMeeting();
      clearFeatureDocument();
      setFeaturePrompt("");
      setSavedFeatureDocuments([]);
      return;
    }
    localStorage.setItem(TOKEN_STORAGE_KEY, t);
    window.dispatchEvent(new Event(TOKEN_CHANGE_EVENT));
  }

  function clearSelectedMeeting() {
    setSelectedMeetingId("");
    setMeeting(null);
    setChunks([]);
    setShowRawSummary(false);
    setMeetUrl("");
    setBotSessionId("");
    setBotStatus("");
  }

  function selectMeeting(meetingId: string) {
    setSelectedMeetingId(meetingId);
    setShowRawSummary(false);
    setBotSessionId("");
    setBotStatus("");
  }

  function clearFeatureDocument() {
    setFeatureDocument("");
    setFeatureDocumentModel("");
    setFeatureDocumentMeetings([]);
    setFeatureDocumentCopied(false);
    setFeatureDocumentSavedId("");
  }

  async function apiFetch(path: string, init?: RequestInit) {
    const headers = new Headers(init?.headers);
    if (!headers.has("Content-Type") && init?.body) headers.set("Content-Type", "application/json");
    if (token) headers.set("Authorization", `Bearer ${token}`);
    const res = await fetch(`${apiBase}${path}`, { ...init, headers });
    if (res.status === 401) {
      applyToken("");
    }
    return res;
  }

  async function refreshMeAndData() {
    setError("");
    try {
      const meRes = await apiFetch("/api/auth/me");
      if (!meRes.ok) throw new Error(await meRes.text());
      const meData = (await meRes.json()) as { user: User | null };
      setUser(meData.user);

      const projectsRes = await apiFetch("/api/projects");
      if (!projectsRes.ok) throw new Error(await projectsRes.text());
      const projectsData = (await projectsRes.json()) as { projects: Project[] };
      setProjects(projectsData.projects);
      if (!selectedProjectId && projectsData.projects[0]?.id) {
        const id = projectsData.projects[0].id;
        setSelectedProjectId(id);
        const p = projectsData.projects.find((x) => x.id === id);
        setProjectSlackEmail(p?.slackChannelEmail ?? "");
        setProjectTeamsEmail(p?.teamsChannelEmail ?? "");
      } else {
        const p = projectsData.projects.find((x) => x.id === selectedProjectId);
        setProjectSlackEmail(p?.slackChannelEmail ?? "");
        setProjectTeamsEmail(p?.teamsChannelEmail ?? "");
      }
      await refreshMeetings();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load user");
    }
  }

  async function refreshMeetings() {
    if (!token) return;
    setError("");
    setBusy("refresh");
    try {
      const q = new URLSearchParams({ take: "200" });
      if (selectedProjectId) q.set("projectId", selectedProjectId);
      const res = await apiFetch(`/api/meetings?${q.toString()}`);
      if (!res.ok) throw new Error(await res.text());
      const data = (await res.json()) as { meetings: MeetingListItem[] };
      setMeetings(data.meetings);
      if (!selectedMeetingId && data.meetings[0]?.id) selectMeeting(data.meetings[0].id);
      if (selectedMeetingId && !data.meetings.some((m) => m.id === selectedMeetingId)) {
        if (data.meetings[0]?.id) selectMeeting(data.meetings[0].id);
        else clearSelectedMeeting();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load meetings");
    } finally {
      setBusy(null);
    }
  }

  async function refreshSelected(meetingId: string) {
    if (!token) return;
    setError("");
    try {
      const [meetingRes, chunksRes] = await Promise.all([
        apiFetch(`/api/meetings/${meetingId}`),
        apiFetch(`/api/meetings/${meetingId}/chunks?take=2000`),
      ]);

      if (!meetingRes.ok) throw new Error(await meetingRes.text());
      if (!chunksRes.ok) throw new Error(await chunksRes.text());

      const meetingData = (await meetingRes.json()) as { meeting: Meeting };
      const chunksData = (await chunksRes.json()) as { chunks: TranscriptChunk[] };

      setMeeting(meetingData.meeting);
      setChunks(chunksData.chunks);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load meeting details");
    }
  }

  async function refreshFeatureDocuments(projectId: string) {
    if (!token) return;
    try {
      const res = await apiFetch(`/api/projects/${projectId}/feature-documents`);
      if (!res.ok) throw new Error(await res.text());
      const data = (await res.json()) as { documents: SavedFeatureDocument[] };
      setSavedFeatureDocuments(data.documents);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load saved feature documents");
    }
  }

  async function createMeeting() {
    if (!token) {
      setError("Please login first.");
      return;
    }
    setError("");
    setBusy("create");
    try {
      const res = await apiFetch(`/api/meetings`, {
        method: "POST",
        body: JSON.stringify({
          title: newTitle.trim() ? newTitle.trim() : undefined,
          projectId: selectedProjectId || undefined,
        }),
      });

      if (!res.ok) throw new Error(await res.text());
      const data = (await res.json()) as { meeting: { id: string } };
      await refreshMeetings();
      setSelectedMeetingId(data.meeting.id);
      setActiveTab("transcript");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to create meeting");
    } finally {
      setBusy(null);
    }
  }

  async function sendChunk() {
    if (!token) {
      setError("Please login first.");
      return;
    }
    if (!selectedMeetingId) {
      setError("Select or create a meeting first.");
      return;
    }
    if (!text.trim()) return;

    setError("");
    setBusy("send");
    try {
      const at = new Date().toISOString();
      const res = await apiFetch(`/api/meetings/${selectedMeetingId}/transcript`, {
        method: "POST",
        body: JSON.stringify({ speaker: speaker.trim() ? speaker.trim() : undefined, text: text.trim(), at }),
      });

      if (!res.ok) throw new Error(await res.text());
      setText("");
      await refreshSelected(selectedMeetingId);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to send chunk");
    } finally {
      setBusy(null);
    }
  }

  async function finalize() {
    if (!token) {
      setError("Please login first.");
      return;
    }
    if (!selectedMeetingId) {
      setError("Select or create a meeting first.");
      return;
    }
    setError("");
    setBusy("finalize");
    try {
      const res = await apiFetch(`/api/meetings/${selectedMeetingId}/finalize`, { method: "POST" });
      if (!res.ok) throw new Error(await res.text());
      await refreshMeetings();
      await refreshSelected(selectedMeetingId);
      setActiveTab("summary");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to finalize");
    } finally {
      setBusy(null);
    }
  }

  async function regenerateSummary() {
    if (!selectedMeetingId) return;
    await finalize();
  }

  async function deleteMeeting() {
    if (!token || !selectedMeetingId) return;
    const confirmed = window.confirm("Delete this meeting permanently?");
    if (!confirmed) return;
    const password = window.prompt("Enter your password to delete this meeting:");
    if (!password) return;

    setError("");
    setBusy("delete");
    try {
      const res = await apiFetch(`/api/meetings/${selectedMeetingId}`, {
        method: "DELETE",
        body: JSON.stringify({ password }),
      });
      if (!res.ok) throw new Error(await res.text());
      clearSelectedMeeting();
      await refreshMeetings();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to delete meeting");
    } finally {
      setBusy(null);
    }
  }

  async function deleteProject() {
    if (!token || !selectedProjectId) return;
    const selectedProject = projects.find((p) => p.id === selectedProjectId);
    const confirmed = window.confirm(`Delete project "${selectedProject?.name ?? "this project"}" permanently?`);
    if (!confirmed) return;
    const password = window.prompt("Enter your password to delete this project:");
    if (!password) return;

    setError("");
    setBusy("delete");
    try {
      const res = await apiFetch(`/api/projects/${selectedProjectId}`, {
        method: "DELETE",
        body: JSON.stringify({ password }),
      });
      if (!res.ok) throw new Error(await res.text());
      clearSelectedMeeting();
      setSelectedProjectId("");
      await refreshMeAndData();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to delete project");
    } finally {
      setBusy(null);
    }
  }

  async function shareToEmail(to: string) {
    if (!selectedMeetingId) return;
    if (!to.trim()) {
      setError("Enter a channel email address.");
      return;
    }
    const includeTranscript = showIncludeTranscriptOption ? includeTranscriptInShare : true;
    setError("");
    setBusy("share");
    try {
      const res = await apiFetch(`/api/meetings/${selectedMeetingId}/share/email`, {
        method: "POST",
        body: JSON.stringify({ to: to.trim(), includeTranscript }),
      });
      if (!res.ok) throw new Error(await res.text());
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to share by email");
    } finally {
      setBusy(null);
    }
  }

  async function generateFeatureDocument() {
    if (!token) {
      setError("Please login first.");
      return;
    }
    if (!selectedProjectId) {
      setError("Select a project first.");
      return;
    }
    if (!featurePrompt.trim()) {
      setError("Enter a feature or document prompt first.");
      return;
    }

    setError("");
    setBusy("featureDoc");
    setFeatureDocumentCopied(false);
    try {
      const res = await apiFetch(`/api/projects/${selectedProjectId}/feature-document`, {
        method: "POST",
        body: JSON.stringify({ prompt: featurePrompt.trim() }),
      });
      if (!res.ok) throw new Error(await res.text());

      const data = (await res.json()) as {
        document: string;
        model: string;
        meetings: FeatureDocumentMeeting[];
      };
      setFeatureDocument(data.document);
      setFeatureDocumentModel(data.model);
      setFeatureDocumentMeetings(data.meetings);
      setActiveTab("summary");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to generate feature document");
    } finally {
      setBusy(null);
    }
  }

  async function copyFeatureDocument() {
    if (!featureDocument) return;
    try {
      await navigator.clipboard.writeText(featureDocument);
      setFeatureDocumentCopied(true);
      window.setTimeout(() => setFeatureDocumentCopied(false), 1800);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to copy document");
    }
  }

  async function saveFeatureDocument() {
    if (!token) {
      setError("Please login first.");
      return;
    }
    if (!selectedProjectId) {
      setError("Select a project first.");
      return;
    }
    if (!featureDocument.trim()) {
      setError("Generate a feature document first.");
      return;
    }

    setError("");
    setBusy("saveFeatureDoc");
    try {
      const res = await apiFetch(`/api/projects/${selectedProjectId}/feature-documents`, {
        method: "POST",
        body: JSON.stringify({
          prompt: featurePrompt.trim() || "Feature review document",
          document: featureDocument,
          model: featureDocumentModel || undefined,
          sourceMeetingIds: featureDocumentMeetings.map((meeting) => meeting.id),
        }),
      });
      if (!res.ok) throw new Error(await res.text());

      const data = (await res.json()) as {
        document: {
          id: string;
          title: string;
          prompt: string;
          model: string | null;
          sourceMeetingIds: string[];
          createdAt: string;
          updatedAt: string;
        };
      };

      setFeatureDocumentSavedId(data.document.id);
      setSavedFeatureDocuments((current) => [
        data.document,
        ...current.filter((item) => item.id !== data.document.id),
      ]);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to save feature document");
    } finally {
      setBusy(null);
    }
  }

  async function sendFeatureDocument(target: "slack" | "teams") {
    if (!token) {
      setError("Please login first.");
      return;
    }
    if (!selectedProjectId) {
      setError("Select a project first.");
      return;
    }
    if (!featureDocument.trim()) {
      setError("Generate a feature document first.");
      return;
    }

    setError("");
    setBusy("share");
    try {
      const res = await apiFetch(`/api/projects/${selectedProjectId}/feature-documents/send`, {
        method: "POST",
        body: JSON.stringify({
          target,
          title: featureDocument.split(/\r?\n/).find((line) => line.trim())?.replace(/^#+\s*/, "").trim() || undefined,
          document: featureDocument,
        }),
      });
      if (!res.ok) throw new Error(await res.text());
    } catch (e) {
      setError(e instanceof Error ? e.message : `Failed to send document to ${target}`);
    } finally {
      setBusy(null);
    }
  }

  /*
    Bot UI is intentionally disabled because it is not stable yet.
    Flip `botUiEnabled` to true to re-enable without re-implementing anything.
  */
  async function refreshBotStatus(meetingId: string) {
    if (!token) return;
    if (!botUiEnabled) return;
    setError("");
    try {
      const res = await apiFetch(`/api/bot/sessions`);
      if (!res.ok) throw new Error(await res.text());
      const data = (await res.json()) as {
        sessions: Array<{ sessionId: string; meetingId: string; status: string; meetUrl: string }>;
      };

      const session =
        data.sessions.find((s) => s.meetingId === meetingId && (s.status === "running" || s.status === "starting")) ??
        data.sessions.find((s) => s.meetingId === meetingId) ??
        null;

      setBotSessionId(session?.sessionId ?? "");
      setBotStatus(session ? `${session.status}` : "");
      if (session?.meetUrl && !meetUrl) setMeetUrl(session.meetUrl);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load bot sessions");
    }
  }

  async function startBot() {
    if (!token) {
      setError("Please login first.");
      return;
    }
    if (!selectedMeetingId) {
      setError("Select a meeting first.");
      return;
    }
    if (!meetUrl.trim()) {
      setError("Paste a Google Meet URL first.");
      return;
    }
    if (!botUiEnabled) return;

    setError("");
    setBusy("refresh");
    try {
      const res = await apiFetch(`/api/bot/join`, {
        method: "POST",
        body: JSON.stringify({ meetingId: selectedMeetingId, meetUrl: meetUrl.trim() }),
      });
      if (!res.ok) throw new Error(await res.text());
      await refreshBotStatus(selectedMeetingId);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to start bot");
    } finally {
      setBusy(null);
    }
  }

  async function stopBot() {
    if (!token) return;
    if (!botSessionId) return;
    if (!botUiEnabled) return;
    setError("");
    setBusy("refresh");
    try {
      const res = await apiFetch(`/api/bot/${botSessionId}/stop`, { method: "POST" });
      if (!res.ok) throw new Error(await res.text());
      await refreshBotStatus(selectedMeetingId);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to stop bot");
    } finally {
      setBusy(null);
    }
  }

  async function submitAuth() {
    setError("");
    setBusy("refresh");
    try {
      const path = authMode === "login" ? "/api/auth/login" : "/api/auth/register";
      const res = await fetch(`${apiBase}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: authEmail, password: authPassword }),
      });

      if (!res.ok) throw new Error(await res.text());
      const data = (await res.json()) as { token: string; user: User };
      applyToken(data.token);
      setUser(data.user);
      setAuthPassword("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Auth failed");
    } finally {
      setBusy(null);
    }
  }

  function logout() {
    applyToken("");
  }

  async function createProject() {
    if (!token) return;
    if (!newProjectName.trim()) return;
    setError("");
    setBusy("refresh");
    try {
      const res = await apiFetch(`/api/projects`, {
        method: "POST",
        body: JSON.stringify({ name: newProjectName.trim() }),
      });
      if (!res.ok) throw new Error(await res.text());
      setNewProjectName("");
      await refreshMeAndData();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to create project");
    } finally {
      setBusy(null);
    }
  }

  async function saveProjectChannels() {
    if (!selectedProjectId) return;
    setError("");
    setBusy("share");
    try {
      const res = await apiFetch(`/api/projects/${selectedProjectId}`, {
        method: "PATCH",
        body: JSON.stringify({
          slackChannelEmail: projectSlackEmail.trim() ? projectSlackEmail.trim() : null,
          teamsChannelEmail: projectTeamsEmail.trim() ? projectTeamsEmail.trim() : null,
        }),
      });
      if (!res.ok) throw new Error(await res.text());
      await refreshMeAndData();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to save project channels");
    } finally {
      setBusy(null);
    }
  }

  const filteredMeetings = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return meetings;
    return meetings.filter((m) => {
      const title = (m.title ?? "untitled").toLowerCase();
      const startedAt = new Date(m.startedAt).toLocaleString().toLowerCase();
      return title.includes(q) || m.id.toLowerCase().includes(q) || startedAt.includes(q);
    });
  }, [meetings, search]);

  const selectedInList = useMemo(() => meetings.find((m) => m.id === selectedMeetingId) ?? null, [meetings, selectedMeetingId]);
  const selectedProject = useMemo(() => projects.find((p) => p.id === selectedProjectId) ?? null, [projects, selectedProjectId]);

  const dtf = useMemo(
    () =>
      new Intl.DateTimeFormat(undefined, {
        year: "numeric",
        month: "short",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      }),
    [],
  );

  const summary = useMemo(() => parseMeetingSummary(meeting?.summaryJson), [meeting?.summaryJson]);
  const decisionGroups = useMemo(() => groupDecisionsByTopic(summary?.decisionsMade ?? []), [summary?.decisionsMade]);
  const actionGroups = useMemo(() => groupActionItemsByAssignee(summary?.actionItems ?? []), [summary?.actionItems]);

  if (!token) {
    return (
      <div className={styles.page}>
        <main className={styles.main}>
          <header className={styles.header}>
            <div>
              <div className={styles.h1}>AI Note Taker</div>
              <div className={styles.sub}>Login to access your projects and meetings</div>
            </div>
            <div className={styles.headerRight}>
              <div className={styles.apiPill}>API: {apiBase}</div>
            </div>
          </header>

          {error ? <div className={styles.error}>{error}</div> : null}

          <section className={styles.card}>
            <div className={styles.row}>
              <button
                className={authMode === "login" ? styles.tabActive : styles.tab}
                onClick={() => setAuthMode("login")}
                disabled={busy !== null}
              >
                Login
              </button>
              <button
                className={authMode === "register" ? styles.tabActive : styles.tab}
                onClick={() => setAuthMode("register")}
                disabled={busy !== null}
              >
                Register
              </button>
            </div>
            <div className={styles.row}>
              <label className={styles.label}>
                Email
                <input className={styles.input} value={authEmail} onChange={(e) => setAuthEmail(e.target.value)} />
              </label>
            </div>
            <div className={styles.row}>
              <label className={styles.label}>
                Password
                <input
                  className={styles.input}
                  type="password"
                  value={authPassword}
                  onChange={(e) => setAuthPassword(e.target.value)}
                />
              </label>
            </div>
            <div className={styles.row}>
              <button className={styles.button} onClick={submitAuth} disabled={busy !== null || !authEmail || !authPassword}>
                {busy === "refresh" ? "Please wait..." : authMode === "login" ? "Login" : "Create account"}
              </button>
            </div>
          </section>
        </main>
      </div>
    );
  }

  return (
    <div className={styles.page}>
      <main className={styles.main}>
        <header className={styles.header}>
          <div>
            <div className={styles.h1}>AI Note Taker</div>
            <div className={styles.sub}>Meetings • transcripts • summaries</div>
          </div>
          <div className={styles.headerRight}>
            <div className={styles.apiPill}>API: {apiBase}</div>
            {user ? <div className={styles.apiPill}>{user.email}</div> : null}
            <Link href="/feature-documents" className={`${styles.buttonSecondary} ${styles.buttonLink}`}>
              Feature documents
            </Link>
            <button className={styles.buttonSecondary} onClick={logout} disabled={busy !== null}>
              Logout
            </button>
            <button className={styles.buttonSecondary} onClick={refreshMeetings} disabled={busy !== null}>
              {busy === "refresh" ? "Refreshing..." : "Refresh"}
            </button>
          </div>
        </header>

        {error ? <div className={styles.error}>{error}</div> : null}

        <div className={styles.shell}>
          <aside className={styles.sidebar}>
            <div className={styles.sidebarTop}>
              <label className={styles.label}>
                Project
                <select
                  className={styles.input}
                  value={selectedProjectId}
                  onChange={(e) => {
                    const nextProjectId = e.target.value;
                    setSelectedProjectId(nextProjectId);
                    setShowProjectSettings(false);
                    clearSelectedMeeting();
                    clearFeatureDocument();
                    setSavedFeatureDocuments([]);
                    const p = projects.find((x) => x.id === nextProjectId);
                    setProjectSlackEmail(p?.slackChannelEmail ?? "");
                    setProjectTeamsEmail(p?.teamsChannelEmail ?? "");
                  }}
                >
                  <option value="">All projects</option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </label>
              {selectedProject ? (
                <div className={styles.row}>
                  <button className={styles.chipButton} onClick={() => setShowProjectSettings((value) => !value)} disabled={busy !== null}>
                    {showProjectSettings ? "Hide project settings" : "Project settings"}
                  </button>
                </div>
              ) : null}
              {selectedProject && showProjectSettings ? (
                <div className={styles.card}>
                  <div className={styles.kv}>
                    <div className={styles.k}>Project</div>
                    <div className={styles.v}>{selectedProject.name}</div>
                  </div>
                  <div className={styles.summaryText}>
                    Only the project owner can delete this project. You will be asked for your password before deletion.
                  </div>
                  <div className={styles.row}>
                    <button
                      className={styles.buttonDanger}
                      onClick={deleteProject}
                      disabled={busy !== null || selectedProject.ownerId !== user?.id}
                    >
                      {busy === "delete" ? "Deleting..." : "Delete project"}
                    </button>
                  </div>
                </div>
              ) : null}
              <label className={styles.label}>
                Search meetings
                <input
                  className={styles.input}
                  placeholder="Search by title, id, or date…"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </label>
              <div className={styles.row}>
                <input
                  className={styles.input}
                  placeholder="New project name…"
                  value={newProjectName}
                  onChange={(e) => setNewProjectName(e.target.value)}
                />
                <button className={styles.buttonSecondary} onClick={createProject} disabled={busy !== null || !newProjectName.trim()}>
                  Create
                </button>
              </div>
            </div>

            <div className={styles.meetingList}>
              {filteredMeetings.length === 0 ? (
                <div className={styles.empty}>No meetings found.</div>
              ) : (
                filteredMeetings.map((m) => {
                  const isActive = m.id === selectedMeetingId;
                  const title = m.title ?? "Untitled meeting";
                  const when = dtf.format(new Date(m.startedAt));
                  return (
                    <button
                      key={m.id}
                      className={isActive ? styles.meetingItemActive : styles.meetingItem}
                      onClick={() => selectMeeting(m.id)}
                    >
                      <div className={styles.meetingTitleRow}>
                        <div className={styles.meetingTitle}>{title}</div>
                        {m.hasSummary ? <div className={styles.badge}>Summary</div> : null}
                      </div>
                      <div className={styles.meetingMeta}>
                        <span>{when}</span>
                        <span className={styles.dot}>•</span>
                        <span className={styles.mono}>{m.id.slice(0, 8)}</span>
                      </div>
                    </button>
                  );
                })
              )}
            </div>

            <div className={styles.sidebarBottom}>
              <div className={styles.card}>
                <div className={styles.row}>
                  <label className={styles.label}>
                    New meeting title
                    <input className={styles.input} value={newTitle} onChange={(e) => setNewTitle(e.target.value)} />
                  </label>
                </div>
                <div className={styles.row}>
                  <button className={styles.button} onClick={createMeeting} disabled={busy !== null}>
                    {busy === "create" ? "Creating..." : "Create meeting"}
                  </button>
                </div>
              </div>
            </div>
          </aside>

          <section className={styles.content}>
            <div className={styles.contentHeader}>
              <div className={styles.contentTitle}>
                {selectedInList?.title ?? (selectedMeetingId ? "Untitled meeting" : "Select a meeting")}
              </div>
              <div className={styles.contentActions}>
                <button className={styles.button} onClick={finalize} disabled={busy !== null || !selectedMeetingId}>
                  {busy === "finalize" ? "Summarizing..." : "Finalize + summarize"}
                </button>
                <button
                  className={styles.buttonSecondary}
                  onClick={regenerateSummary}
                  disabled={busy !== null || !selectedMeetingId || !meeting?.summaryJson}
                >
                  {busy === "finalize" ? "Regenerating..." : "Regenerate summary"}
                </button>
                <button className={styles.buttonDanger} onClick={deleteMeeting} disabled={busy !== null || !selectedMeetingId}>
                  {busy === "delete" ? "Deleting..." : "Delete meeting"}
                </button>
              </div>
            </div>

            <div className={styles.metaGrid}>
              <div className={styles.metaCard}>
                <div className={styles.k}>Meeting ID</div>
                <div className={styles.vMono}>{selectedMeetingId || "—"}</div>
              </div>
              <div className={styles.metaCard}>
                <div className={styles.k}>Started</div>
                <div className={styles.v}>{meeting ? dtf.format(new Date(meeting.startedAt)) : "—"}</div>
              </div>
              <div className={styles.metaCard}>
                <div className={styles.k}>Ended</div>
                <div className={styles.v}>{meeting?.endedAt ? dtf.format(new Date(meeting.endedAt)) : "—"}</div>
              </div>
              <div className={styles.metaCard}>
                <div className={styles.k}>Model</div>
                <div className={styles.v}>{meeting?.summaryModel ?? "—"}</div>
              </div>
            </div>

            {botUiEnabled ? (
              <div className={styles.card}>
                <div className={styles.row}>
                  <label className={styles.label}>
                    Google Meet URL (for bot)
                    <input className={styles.input} value={meetUrl} onChange={(e) => setMeetUrl(e.target.value)} />
                  </label>
                </div>
                <div className={styles.row}>
                  <button className={styles.button} onClick={startBot} disabled={busy !== null || !selectedMeetingId}>
                    Start bot
                  </button>
                  <button className={styles.buttonSecondary} onClick={stopBot} disabled={busy !== null || !botSessionId}>
                    Stop bot
                  </button>
                  <button
                    className={styles.buttonSecondary}
                    onClick={() => selectedMeetingId && refreshBotStatus(selectedMeetingId)}
                    disabled={busy !== null || !selectedMeetingId}
                  >
                    Refresh bot status
                  </button>
                  <div className={styles.kv}>
                    <div className={styles.k}>Bot</div>
                    <div className={styles.v}>{botStatus ? `${botStatus}${botSessionId ? ` (${botSessionId})` : ""}` : "—"}</div>
                  </div>
                </div>
                <div className={styles.summaryText}>
                  Bot note: this is a prototype. The meeting host may need to admit the bot. Captions must be available in the meeting.
                </div>
              </div>
            ) : null}

            <div className={styles.card}>
              <div className={styles.row}>
                <button
                  className={activeTab === "transcript" ? styles.tabActive : styles.tab}
                  onClick={() => setActiveTab("transcript")}
                >
                  Transcript
                </button>
                <button
                  className={activeTab === "summary" ? styles.tabActive : styles.tab}
                  onClick={() => setActiveTab("summary")}
                >
                  Summary
                </button>
              </div>

              {activeTab === "transcript" ? (
                <>
                  <div className={styles.row}>
                    <label className={styles.label}>
                      Speaker
                      <input className={styles.input} value={speaker} onChange={(e) => setSpeaker(e.target.value)} />
                    </label>
                  </div>
                  <div className={styles.row}>
                    <label className={styles.label}>
                      Add transcript chunk
                      <textarea className={styles.textarea} value={text} onChange={(e) => setText(e.target.value)} />
                    </label>
                  </div>
                  <div className={styles.row}>
                    <button className={styles.button} onClick={sendChunk} disabled={busy !== null || !text.trim()}>
                      {busy === "send" ? "Sending..." : "Send chunk"}
                    </button>
                    <button
                      className={styles.buttonSecondary}
                      onClick={() => selectedMeetingId && refreshSelected(selectedMeetingId)}
                      disabled={busy !== null || !selectedMeetingId}
                    >
                      Reload transcript
                    </button>
                  </div>

                  <div className={styles.transcript}>
                    {chunks.length === 0 ? (
                      <div className={styles.empty}>No transcript yet.</div>
                    ) : (
                      chunks.map((c) => (
                        <div key={c.id} className={styles.chunkRow}>
                          <div className={styles.chunkMeta}>
                            <span className={styles.chunkSpeaker}>{c.speaker ?? "Speaker"}</span>
                            <span className={styles.dot}>•</span>
                            <span className={styles.chunkTime}>{dtf.format(new Date(c.at))}</span>
                          </div>
                          <div className={styles.chunkText}>{c.text}</div>
                        </div>
                      ))
                    )}
                  </div>
                </>
              ) : (
                <div className={styles.summaryWrap}>
                  <div className={styles.card}>
                    <div className={styles.row}>
                      <label className={styles.label}>
                        Feature / client review prompt
                        <textarea
                          className={styles.textarea}
                          placeholder="Example: Create a client-ready document for the Slack and Teams sharing feature, covering current agreed behavior, latest wording, open questions, and next steps."
                          value={featurePrompt}
                          onChange={(e) => setFeaturePrompt(e.target.value)}
                        />
                      </label>
                    </div>
                    <div className={styles.row}>
                      <button
                        className={styles.button}
                        onClick={generateFeatureDocument}
                        disabled={busy !== null || !selectedProjectId || !featurePrompt.trim()}
                      >
                        {busy === "featureDoc" ? "Generating..." : "Generate feature document"}
                      </button>
                      <button
                        className={styles.buttonSecondary}
                        onClick={copyFeatureDocument}
                        disabled={busy !== null || !featureDocument}
                      >
                        {featureDocumentCopied ? "Copied" : "Copy document"}
                      </button>
                      <button
                        className={styles.buttonSecondary}
                        onClick={saveFeatureDocument}
                        disabled={busy !== null || !featureDocument}
                      >
                        {busy === "saveFeatureDoc" ? "Saving..." : featureDocumentSavedId ? "Saved" : "Save document"}
                      </button>
                      <button
                        className={styles.button}
                        onClick={() => sendFeatureDocument("slack")}
                        disabled={busy !== null || !featureDocument || !projectSlackEmail.trim()}
                      >
                        {busy === "share" ? "Sending..." : "Send doc to Slack"}
                      </button>
                      <button
                        className={styles.buttonSecondary}
                        onClick={() => sendFeatureDocument("teams")}
                        disabled={busy !== null || !featureDocument || !projectTeamsEmail.trim()}
                      >
                        {busy === "share" ? "Sending..." : "Send doc to Teams"}
                      </button>
                    </div>
                    <div className={styles.summaryText}>
                      Uses finalized meetings from the selected project only. When older notes conflict with newer ones, the latest finalized meeting wording is treated as the source of truth.
                    </div>
                    {featureDocument ? (
                      <div className={styles.summaryDoc}>
                        <div className={styles.summaryTitle}>Feature Review Document</div>
                        <div className={styles.summaryMeta}>
                          <span>Project: {selectedProject?.name ?? "—"}</span>
                          <span className={styles.dot}>•</span>
                          <span>Model: {featureDocumentModel || "—"}</span>
                          <span className={styles.dot}>•</span>
                          <span>Meetings used: {featureDocumentMeetings.length}</span>
                        </div>
                        <div className={styles.summarySection}>
                          <div className={styles.summarySectionTitle}>Generated Document</div>
                          <div className={styles.summaryText}>{featureDocument}</div>
                        </div>
                        <div className={styles.summarySection}>
                          <div className={styles.summarySectionTitle}>Source Meetings</div>
                          {featureDocumentMeetings.length ? (
                            <ul className={styles.summaryList}>
                              {featureDocumentMeetings.map((source) => (
                                <li key={`${source.id}-${source.updatedAt}`} className={styles.summaryListItem}>
                                  {(source.title ?? "Untitled meeting") + " • " + (source.endedAt ? dtf.format(new Date(source.endedAt)) : "Not finalized")}
                                </li>
                              ))}
                            </ul>
                          ) : (
                            <div className={styles.summaryText}>—</div>
                          )}
                        </div>
                        <div className={styles.summarySection}>
                          <div className={styles.summarySectionTitle}>Saved Documents</div>
                          {savedFeatureDocuments.length ? (
                            <ul className={styles.summaryList}>
                              {savedFeatureDocuments.map((doc) => (
                                <li key={`${doc.id}-${doc.updatedAt}`} className={styles.summaryListItem}>
                                  {doc.title}{" "}
                                  <span className={styles.muted}>
                                    ({dtf.format(new Date(doc.updatedAt))}{doc.model ? ` • ${doc.model}` : ""})
                                  </span>
                                </li>
                              ))}
                            </ul>
                          ) : (
                            <div className={styles.summaryText}>No saved feature documents yet.</div>
                          )}
                        </div>
                      </div>
                    ) : null}
                  </div>

                  <div className={styles.shareCard}>
                    <div className={styles.row}>
                      <div className={styles.kv}>
                        <div className={styles.k}>Project channels</div>
                        <div className={styles.v}>Saved per project</div>
                      </div>
                    </div>
                    <div className={styles.row}>
                      <label className={styles.label}>
                        Slack channel email (not webhook URL)
                        <input
                          className={styles.input}
                          placeholder="e.g. notes-abc123@yourworkspace.slack.com"
                          value={projectSlackEmail}
                          onChange={(e) => setProjectSlackEmail(e.target.value)}
                        />
                      </label>
                      <label className={styles.label}>
                        Teams channel email
                        <input
                          className={styles.input}
                          placeholder="e.g. 19:xxxxxx@thread.tacv2"
                          value={projectTeamsEmail}
                          onChange={(e) => setProjectTeamsEmail(e.target.value)}
                        />
                      </label>
                    </div>
                    <div className={styles.row}>
                      {showIncludeTranscriptOption ? (
                        <label className={styles.checkboxRow}>
                          <input
                            type="checkbox"
                            checked={includeTranscriptInShare}
                            onChange={(e) => setIncludeTranscriptInShare(e.target.checked)}
                          />
                          Include transcript
                        </label>
                      ) : null}
                      <button className={styles.buttonSecondary} onClick={saveProjectChannels} disabled={busy !== null || !selectedProjectId}>
                        {busy === "share" ? "Saving..." : "Save channels"}
                      </button>
                      <button
                        className={styles.button}
                        onClick={() => shareToEmail(projectSlackEmail)}
                        disabled={busy !== null || !projectSlackEmail.trim()}
                      >
                        {busy === "share" ? "Sending..." : "Send to Slack"}
                      </button>
                      <button
                        className={styles.buttonSecondary}
                        onClick={() => shareToEmail(projectTeamsEmail)}
                        disabled={busy !== null || !projectTeamsEmail.trim()}
                      >
                        {busy === "share" ? "Sending..." : "Send to Teams"}
                      </button>
                    </div>
                  </div>

                  {summary ? (
                    <>
                      <div className={styles.summaryDoc}>
                        <div className={styles.summaryTitle}>{summary.meetingTitle || selectedInList?.title || "Meeting Summary"}</div>
                        <div className={styles.summaryMeta}>
                          <span>{meeting ? dtf.format(new Date(meeting.startedAt)) : ""}</span>
                          {meeting?.summaryModel ? (
                            <>
                              <span className={styles.dot}>•</span>
                              <span>Model: {meeting.summaryModel}</span>
                            </>
                          ) : null}
                        </div>

                        <div className={styles.summarySection}>
                          <div className={styles.summarySectionTitle}>Overall Summary</div>
                          <div className={styles.summaryText}>{summary.executiveSummary || "—"}</div>
                        </div>

                        <div className={styles.summarySection}>
                          <div className={styles.summarySectionTitle}>Summary By Topic</div>
                          {decisionGroups.length ? (
                            <div className={styles.topicGroups}>
                              {decisionGroups.map((g) => (
                                <div key={g.topic} className={styles.topicGroup}>
                                  <div className={styles.topicTitle}>{g.topic}</div>
                                  {(() => {
                                    const split = splitTopicPoints(g.points);
                                    return (
                                      <div className={styles.topicParts}>
                                        <div className={styles.topicPart}>
                                          <div className={styles.topicPartTitle}>Summary</div>
                                          {split.summary.length ? (
                                            <ul className={styles.summaryList}>
                                              {split.summary.map((p, i) => (
                                                <li key={`${g.topic}-s-${i}-${p}`} className={styles.summaryListItem}>
                                                  {p}
                                                </li>
                                              ))}
                                            </ul>
                                          ) : (
                                            <div className={styles.summaryText}>—</div>
                                          )}
                                        </div>
                                        <div className={styles.topicPart}>
                                          <div className={styles.topicPartTitle}>Discussion Points</div>
                                          {split.discussion.length ? (
                                            <ul className={styles.summaryList}>
                                              {split.discussion.map((p, i) => (
                                                <li key={`${g.topic}-d-${i}-${p}`} className={styles.summaryListItem}>
                                                  {p}
                                                </li>
                                              ))}
                                            </ul>
                                          ) : (
                                            <div className={styles.summaryText}>—</div>
                                          )}
                                        </div>
                                        {split.other.length ? (
                                          <div className={styles.topicPart}>
                                            <div className={styles.topicPartTitle}>Other</div>
                                            <ul className={styles.summaryList}>
                                              {split.other.map((p, i) => (
                                                <li key={`${g.topic}-o-${i}-${p}`} className={styles.summaryListItem}>
                                                  {p}
                                                </li>
                                              ))}
                                            </ul>
                                          </div>
                                        ) : null}
                                      </div>
                                    );
                                  })()}
                                </div>
                              ))}
                            </div>
                          ) : (
                            <div className={styles.summaryText}>—</div>
                          )}
                        </div>

                        <div className={styles.summarySection}>
                          <div className={styles.summarySectionTitle}>Action Items (by Member)</div>
                          {actionGroups.length ? (
                            <div className={styles.topicGroups}>
                              {actionGroups.map((g) => (
                                <div key={g.assignee} className={styles.topicGroup}>
                                  <div className={styles.topicTitle}>{g.assignee}</div>
                                  <ul className={styles.summaryList}>
                                    {g.items.map((a, i) => (
                                      <li key={`${g.assignee}-${i}-${a.task}-${a.deadline ?? ""}`} className={styles.summaryListItem}>
                                        {a.task}
                                        {a.deadline ? <span className={styles.muted}> (deadline: {a.deadline})</span> : null}
                                      </li>
                                    ))}
                                  </ul>
                                </div>
                              ))}
                            </div>
                          ) : (
                            <div className={styles.summaryText}>—</div>
                          )}
                        </div>
                      </div>

                      <div className={styles.row}>
                        <button className={styles.buttonSecondary} onClick={() => setShowRawSummary((v) => !v)}>
                          {showRawSummary ? "Hide raw JSON" : "Show raw JSON"}
                        </button>
                      </div>

                      {showRawSummary ? <pre className={styles.pre}>{JSON.stringify(meeting?.summaryJson, null, 2)}</pre> : null}
                    </>
                  ) : (
                    <pre className={styles.pre}>
                      {meeting?.summaryJson ? JSON.stringify(meeting.summaryJson, null, 2) : "Finalize meeting to generate summary."}
                    </pre>
                  )}
                </div>
              )}
            </div>
          </section>
        </div>
      </main>
    </div>
  );
}

function parseMeetingSummary(input: unknown): MeetingSummary | null {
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

  return {
    meetingTitle,
    executiveSummary,
    decisionsMade,
    actionItems,
  };
}

function groupDecisionsByTopic(decisionsMade: string[]) {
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
    if (left && right && left.length <= 60) return { topic: left, point: right };
  }

  return { topic: "General", point: input.trim() };
}

function splitTopicPoints(points: string[]): { summary: string[]; discussion: string[]; other: string[] } {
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

function groupActionItemsByAssignee(actionItems: { assignee: string; task: string; deadline?: string }[]) {
  const groups = new Map<string, { assignee: string; items: { task: string; deadline?: string }[] }>();
  for (const a of actionItems) {
    const key = (a.assignee || "Unassigned").trim() || "Unassigned";
    if (!groups.has(key)) groups.set(key, { assignee: key, items: [] });
    groups.get(key)!.items.push({ task: a.task || "—", deadline: a.deadline });
  }
  return Array.from(groups.values());
}
