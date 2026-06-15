"use client";

import Link from "next/link";
import styles from "../page.module.css";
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

type Project = {
  id: string;
  name: string;
  updatedAt: string;
  ownerId: string;
  slackChannelEmail?: string | null;
  teamsChannelEmail?: string | null;
};

type GeneratedMeeting = {
  id: string;
  projectId: string;
  projectName: string;
  title: string | null;
  endedAt: string | null;
  updatedAt: string;
};

type SavedFeatureDocument = {
  id: string;
  title: string;
  prompt: string;
  model: string | null;
  sourceMeetingIds: string[];
  createdAt: string;
  updatedAt: string;
};

type SavedFeatureDocumentDetail = SavedFeatureDocument & {
  projectId: string;
  projectName: string;
  documentText: string;
  sourceMeetings: GeneratedMeeting[];
};

export default function FeatureDocumentsPage() {
  const apiBase = useMemo(() => process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://localhost:4000", []);
  const token = useSyncExternalStore(subscribeTokenStore, getTokenSnapshot, () => "");

  const [projects, setProjects] = useState<Project[]>([]);
  const [selectedProjectIds, setSelectedProjectIds] = useState<string[]>([]);
  const [saveProjectId, setSaveProjectId] = useState("");
  const [featurePrompt, setFeaturePrompt] = useState("");
  const [featureDocument, setFeatureDocument] = useState("");
  const [featureDocumentModel, setFeatureDocumentModel] = useState("");
  const [sourceMeetings, setSourceMeetings] = useState<GeneratedMeeting[]>([]);
  const [savedDocuments, setSavedDocuments] = useState<SavedFeatureDocument[]>([]);
  const [copied, setCopied] = useState(false);
  const [savedDocumentId, setSavedDocumentId] = useState("");
  const [busy, setBusy] = useState<null | "generate" | "save" | "send" | "refresh" | "open" | "delete">(null);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!token) {
      setProjects([]);
      setSelectedProjectIds([]);
      setSaveProjectId("");
      setSavedDocuments([]);
      return;
    }
    void refreshProjects();
  }, [token]);

  useEffect(() => {
    if (!selectedProjectIds.length) {
      setSaveProjectId("");
      setSavedDocuments([]);
      return;
    }

    if (!saveProjectId || !selectedProjectIds.includes(saveProjectId)) {
      setSaveProjectId(selectedProjectIds[0]);
      return;
    }

    void refreshSavedDocuments(saveProjectId);
  }, [selectedProjectIds, saveProjectId]);

  const selectedProjects = useMemo(
    () => projects.filter((project) => selectedProjectIds.includes(project.id)),
    [projects, selectedProjectIds],
  );
  const saveProject = useMemo(
    () => projects.find((project) => project.id === saveProjectId) ?? null,
    [projects, saveProjectId],
  );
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

  async function apiFetch(path: string, init?: RequestInit) {
    const headers = new Headers(init?.headers);
    if (!headers.has("Content-Type") && init?.body) headers.set("Content-Type", "application/json");
    if (token) headers.set("Authorization", `Bearer ${token}`);
    return fetch(`${apiBase}${path}`, { ...init, headers });
  }

  async function refreshProjects() {
    setError("");
    setBusy("refresh");
    try {
      const res = await apiFetch("/api/projects");
      if (res.status === 401) {
        localStorage.removeItem(TOKEN_STORAGE_KEY);
        window.dispatchEvent(new Event(TOKEN_CHANGE_EVENT));
        return;
      }
      if (!res.ok) throw new Error(await res.text());

      const data = (await res.json()) as { projects: Project[] };
      setProjects(data.projects);

      if (!selectedProjectIds.length && data.projects[0]?.id) {
        setSelectedProjectIds([data.projects[0].id]);
      } else {
        setSelectedProjectIds((current) => current.filter((id) => data.projects.some((project) => project.id === id)).slice(0, 2));
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load projects");
    } finally {
      setBusy(null);
    }
  }

  async function refreshSavedDocuments(projectId: string) {
    if (!token || !projectId) return;
    try {
      const res = await apiFetch(`/api/projects/${projectId}/feature-documents`);
      if (!res.ok) throw new Error(await res.text());
      const data = (await res.json()) as { documents: SavedFeatureDocument[] };
      setSavedDocuments(data.documents);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load saved documents");
    }
  }

  async function openSavedDocument(documentId: string) {
    if (!token) return;
    setError("");
    setBusy("open");
    try {
      const res = await apiFetch(`/api/feature-documents/${documentId}`);
      if (!res.ok) throw new Error(await res.text());
      const data = (await res.json()) as { document: SavedFeatureDocumentDetail };
      setSaveProjectId(data.document.projectId);
      if (!selectedProjectIds.includes(data.document.projectId)) {
        setSelectedProjectIds([data.document.projectId]);
      }
      setFeaturePrompt(data.document.prompt);
      setFeatureDocument(data.document.documentText);
      setFeatureDocumentModel(data.document.model ?? "");
      setSourceMeetings(data.document.sourceMeetings);
      setSavedDocumentId(data.document.id);
      setCopied(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to open saved document");
    } finally {
      setBusy(null);
    }
  }

  async function downloadSavedDocument(documentId: string) {
    if (!token) return;
    setError("");
    try {
      const res = await apiFetch(`/api/feature-documents/${documentId}/download-docx`);
      if (!res.ok) throw new Error(await res.text());
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      const disposition = res.headers.get("Content-Disposition") || "";
      const match = disposition.match(/filename="([^"]+)"/i);
      anchor.download = match?.[1] || `${sanitizeDownloadName("feature-document")}.docx`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to download saved document");
    }
  }

  async function resendSavedDocument(documentId: string, target: "slack" | "teams") {
    if (!token) return;
    setError("");
    setBusy("send");
    try {
      const res = await apiFetch(`/api/feature-documents/${documentId}/send`, {
        method: "POST",
        body: JSON.stringify({ target }),
      });
      if (!res.ok) throw new Error(await res.text());
    } catch (e) {
      setError(e instanceof Error ? e.message : `Failed to send saved document to ${target}`);
    } finally {
      setBusy(null);
    }
  }

  async function deleteSavedDocument(documentId: string) {
    if (!token) return;
    const confirmed = window.confirm("Delete this saved feature document?");
    if (!confirmed) return;

    setError("");
    setBusy("delete");
    try {
      const res = await apiFetch(`/api/feature-documents/${documentId}`, {
        method: "DELETE",
      });
      if (!res.ok) throw new Error(await res.text());
      setSavedDocuments((current) => current.filter((doc) => doc.id !== documentId));
      if (savedDocumentId === documentId) {
        setSavedDocumentId("");
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to delete saved document");
    } finally {
      setBusy(null);
    }
  }

  function toggleProject(projectId: string) {
    setSelectedProjectIds((current) => {
      if (current.includes(projectId)) return current.filter((id) => id !== projectId);
      if (current.length >= 2) return [current[1], projectId];
      return [...current, projectId];
    });
    setSavedDocumentId("");
  }

  async function generateDocument() {
    if (!token) {
      setError("Please login first.");
      return;
    }
    if (!selectedProjectIds.length) {
      setError("Select at least one project.");
      return;
    }
    if (!featurePrompt.trim()) {
      setError("Enter a prompt first.");
      return;
    }

    setError("");
    setBusy("generate");
    setCopied(false);
    setSavedDocumentId("");
    try {
      const res = await apiFetch("/api/feature-documents/generate", {
        method: "POST",
        body: JSON.stringify({
          projectIds: selectedProjectIds,
          prompt: featurePrompt.trim(),
        }),
      });
      if (!res.ok) throw new Error(await res.text());

      const data = (await res.json()) as {
        document: string;
        model: string;
        meetings: GeneratedMeeting[];
      };
      setFeatureDocument(data.document);
      setFeatureDocumentModel(data.model);
      setSourceMeetings(data.meetings);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to generate feature document");
    } finally {
      setBusy(null);
    }
  }

  async function saveDocument() {
    if (!token) {
      setError("Please login first.");
      return;
    }
    if (!saveProjectId) {
      setError("Choose which project should own the saved document.");
      return;
    }
    if (!featureDocument.trim()) {
      setError("Generate a document first.");
      return;
    }

    setError("");
    setBusy("save");
    try {
      const res = await apiFetch(`/api/projects/${saveProjectId}/feature-documents`, {
        method: "POST",
        body: JSON.stringify({
          prompt: featurePrompt.trim() || "Feature review document",
          document: featureDocument,
          model: featureDocumentModel || undefined,
          sourceMeetingIds: sourceMeetings.map((meeting) => meeting.id),
        }),
      });
      if (!res.ok) throw new Error(await res.text());
      const data = (await res.json()) as { document: SavedFeatureDocument };
      setSavedDocumentId(data.document.id);
      setSavedDocuments((current) => [data.document, ...current.filter((doc) => doc.id !== data.document.id)]);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to save document");
    } finally {
      setBusy(null);
    }
  }

  async function sendDocument(target: "slack" | "teams") {
    if (!token) {
      setError("Please login first.");
      return;
    }
    if (!saveProjectId) {
      setError("Choose which project channel should receive the document.");
      return;
    }
    if (!featureDocument.trim()) {
      setError("Generate a document first.");
      return;
    }

    setError("");
    setBusy("send");
    try {
      const res = await apiFetch(`/api/projects/${saveProjectId}/feature-documents/send`, {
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

  async function copyDocument() {
    if (!featureDocument) return;
    try {
      await navigator.clipboard.writeText(featureDocument);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to copy document");
    }
  }

  if (!token) {
    return (
      <div className={styles.page}>
        <main className={styles.main}>
          <header className={styles.header}>
            <div>
              <div className={styles.h1}>Feature Documents</div>
              <div className={styles.sub}>Login from the home page first, then come back here.</div>
            </div>
            <div className={styles.headerRight}>
              <Link href="/" className={`${styles.buttonSecondary} ${styles.buttonLink}`}>
                Back home
              </Link>
            </div>
          </header>
        </main>
      </div>
    );
  }

  return (
    <div className={styles.page}>
      <main className={styles.main}>
        <header className={styles.header}>
          <div>
            <div className={styles.h1}>Feature Documents</div>
            <div className={styles.sub}>Generate client-ready docs from one or two projects without selecting a meeting first</div>
          </div>
          <div className={styles.headerRight}>
            <div className={styles.apiPill}>API: {apiBase}</div>
            <Link href="/" className={`${styles.buttonSecondary} ${styles.buttonLink}`}>
              Back home
            </Link>
          </div>
        </header>

        {error ? <div className={styles.error}>{error}</div> : null}

        <div className={styles.card}>
          <div className={styles.summarySectionTitle}>Projects</div>
          <div className={styles.summaryText}>Select one or two projects to use as the document context.</div>
          <div className={styles.row}>
            {projects.map((project) => {
              const selected = selectedProjectIds.includes(project.id);
              return (
                <button
                  key={project.id}
                  className={selected ? styles.tabActive : styles.tab}
                  onClick={() => toggleProject(project.id)}
                  disabled={busy !== null}
                >
                  {project.name}
                </button>
              );
            })}
          </div>
          <div className={styles.row}>
            <label className={styles.label}>
              Feature / client review prompt
              <textarea
                className={styles.textarea}
                placeholder="Example: Create a client-ready document comparing the Slack and Teams sharing behavior across these projects, using the latest finalized wording, current agreed scope, risks, and next steps."
                value={featurePrompt}
                onChange={(e) => setFeaturePrompt(e.target.value)}
              />
            </label>
          </div>
          <div className={styles.row}>
            <button className={styles.button} onClick={generateDocument} disabled={busy !== null || !selectedProjectIds.length || !featurePrompt.trim()}>
              {busy === "generate" ? "Generating..." : "Generate feature document"}
            </button>
            <button className={styles.buttonSecondary} onClick={copyDocument} disabled={busy !== null || !featureDocument}>
              {copied ? "Copied" : "Copy document"}
            </button>
          </div>
        </div>

        <div className={styles.card}>
          <div className={styles.row}>
            <label className={styles.label}>
              Save / send under project
              <select className={styles.input} value={saveProjectId} onChange={(e) => setSaveProjectId(e.target.value)}>
                <option value="">Select project</option>
                {selectedProjects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className={styles.row}>
            <button className={styles.buttonSecondary} onClick={saveDocument} disabled={busy !== null || !featureDocument || !saveProjectId}>
              {busy === "save" ? "Saving..." : savedDocumentId ? "Saved" : "Save document"}
            </button>
            <button
              className={styles.button}
              onClick={() => sendDocument("slack")}
              disabled={busy !== null || !featureDocument || !saveProjectId || !saveProject?.slackChannelEmail?.trim()}
            >
              {busy === "send" ? "Sending..." : "Send to Slack"}
            </button>
            <button
              className={styles.buttonSecondary}
              onClick={() => sendDocument("teams")}
              disabled={busy !== null || !featureDocument || !saveProjectId || !saveProject?.teamsChannelEmail?.trim()}
            >
              {busy === "send" ? "Sending..." : "Send to Teams"}
            </button>
          </div>
          <div className={styles.summaryText}>
            Save and channel send use the selected owner project above. This lets you generate from two projects but still store/share the final document under one project.
          </div>
        </div>

        <div className={styles.summaryWrap}>
          <div className={styles.summaryDoc}>
            <div className={styles.summaryTitle}>Generated Document</div>
            <div className={styles.summaryMeta}>
              <span>Projects: {selectedProjects.map((project) => project.name).join(", ") || "—"}</span>
              <span className={styles.dot}>•</span>
              <span>Model: {featureDocumentModel || "—"}</span>
              <span className={styles.dot}>•</span>
              <span>Meetings used: {sourceMeetings.length}</span>
            </div>
            <div className={styles.summarySection}>
              <div className={styles.summarySectionTitle}>Document</div>
              <div className={styles.summaryText}>{featureDocument || "Generate a feature document to see it here."}</div>
            </div>
            <div className={styles.summarySection}>
              <div className={styles.summarySectionTitle}>Source Meetings</div>
              {sourceMeetings.length ? (
                <ul className={styles.summaryList}>
                  {sourceMeetings.map((meeting) => (
                    <li key={`${meeting.projectId}-${meeting.id}`} className={styles.summaryListItem}>
                      {meeting.projectName} • {meeting.title ?? "Untitled meeting"} •{" "}
                      {meeting.endedAt ? dtf.format(new Date(meeting.endedAt)) : "Not finalized"}
                    </li>
                  ))}
                </ul>
              ) : (
                <div className={styles.summaryText}>—</div>
              )}
            </div>
            <div className={styles.summarySection}>
              <div className={styles.summarySectionTitle}>Saved Documents</div>
              {savedDocuments.length ? (
                <ul className={styles.summaryList}>
                  {savedDocuments.map((doc) => (
                    <li key={doc.id} className={styles.summaryListItem}>
                      <div className={styles.row}>
                        <div className={styles.summaryText}>
                          {doc.title} <span className={styles.muted}>({dtf.format(new Date(doc.updatedAt))}{doc.model ? ` • ${doc.model}` : ""})</span>
                        </div>
                        <button className={styles.buttonSecondary} onClick={() => openSavedDocument(doc.id)} disabled={busy !== null}>
                          {busy === "open" && savedDocumentId === doc.id ? "Opening..." : "Open"}
                        </button>
                        <button className={styles.buttonSecondary} onClick={() => downloadSavedDocument(doc.id)} disabled={busy !== null}>
                          Download .docx
                        </button>
                        <button className={styles.button} onClick={() => resendSavedDocument(doc.id, "slack")} disabled={busy !== null || !saveProject?.slackChannelEmail?.trim()}>
                          {busy === "send" ? "Sending..." : "Send Slack"}
                        </button>
                        <button className={styles.buttonSecondary} onClick={() => resendSavedDocument(doc.id, "teams")} disabled={busy !== null || !saveProject?.teamsChannelEmail?.trim()}>
                          {busy === "send" ? "Sending..." : "Send Teams"}
                        </button>
                        <button className={styles.buttonDanger} onClick={() => deleteSavedDocument(doc.id)} disabled={busy !== null}>
                          {busy === "delete" ? "Deleting..." : "Delete"}
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              ) : (
                <div className={styles.summaryText}>No saved documents for the selected owner project yet.</div>
              )}
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}

function sanitizeDownloadName(input: string) {
  return input
    .replace(/[\r\n\t]/g, " ")
    .replace(/[\/\\:*?"<>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120) || "feature-document";
}
