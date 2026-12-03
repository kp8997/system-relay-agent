import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  MAX_IMAGES_PER_MESSAGE as MAX_TASK_IMAGES,
  type ProviderSummary,
  type SkillRecord,
  type TaskImageRef,
  type RepoSummary,
  type TaskAutonomy,
  type TaskFields,
  type TaskRecord,
  type TaskRunRecord,
  type TaskState,
  type VerificationJobRecord,
  type TaskVerify
} from "../shared/chat.js";
import { parseLeadingSlashCommand, setLeadingSlashCommand } from "../shared/slashCommand.js";
import { suggestTaskAutonomy } from "../shared/taskAutonomy.js";
import {
  createTask,
  deleteTask,
  fetchTask,
  fetchTaskTemplate,
  fetchTasks,
  runTaskAgain,
  saveTask,
  setTaskAutoRun,
  stopTask,
  fetchAgentSettings,
  fetchProviderCapabilities,
  fetchSkills,
  retryVerificationDriveUpload,
  uploadTaskImage
} from "./chatClient.js";
import { modelChoices } from "./AgentDefaultsPanel.js";
import { ImageIcon, XIcon } from "./icons.js";
import { formatBytesCompact } from "./imageMeta.js";
import { defaultChoiceLabel, groupModelChoices, selectValue, withoutAgentDefault } from "./modelLabels.js";

const LazyMediaLightbox = lazy(async () => {
  const mod = await import("./MediaLightbox.js");
  return { default: mod.MediaLightbox };
});

const LazyVerificationMediaLightbox = lazy(async () => {
  const mod = await import("./VerificationMediaLightbox.js");
  return { default: mod.VerificationMediaLightbox };
});

function downloadImage(src: string, filename: string) {
  const link = document.createElement("a");
  link.href = src;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

export interface TasksPanelProps {
  repos: readonly RepoSummary[];
  providers: readonly ProviderSummary[];
  /** Open an auto session from a task's run history. */
  onOpenSession?: (sessionId: string) => void;
}

export const TASK_STATE_LABELS: Record<TaskState, string> = {
  draft: "Draft",
  queued: "Queued",
  running: "Running",
  blocked: "Blocked",
  retrying: "Retrying",
  waiting_quota: "Waiting for quota",
  done: "Done",
  failed: "Failed",
  cancelled: "Cancelled"
};

const STATE_CHIP: Record<TaskState, string> = {
  draft: "border-zinc-700 bg-zinc-800/80 text-zinc-300",
  queued: "border-sky-500/40 bg-sky-500/15 text-sky-200",
  running: "border-emerald-500/40 bg-emerald-500/15 text-emerald-200",
  blocked: "border-amber-500/50 bg-amber-500/15 text-amber-200",
  retrying: "border-amber-500/40 bg-amber-500/10 text-amber-200",
  waiting_quota: "border-violet-500/40 bg-violet-500/15 text-violet-200",
  done: "border-emerald-500/30 bg-emerald-500/10 text-emerald-300",
  failed: "border-rose-500/40 bg-rose-500/15 text-rose-200",
  cancelled: "border-zinc-700 bg-zinc-900 text-zinc-400"
};

export function TaskStateChip({ state }: { state: TaskState }) {
  return (
    <span className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium ${STATE_CHIP[state]}`}>
      {state === "running" && <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-emerald-300 motion-safe:animate-pulse" />}
      {TASK_STATE_LABELS[state]}
    </span>
  );
}

const EMPTY_FIELDS: TaskFields = {
  title: "",
  agent: null,
  model: null,
  repo: null,
  branch: null,
  context: [],
  labels: [],
  verify: "none",
  autonomy: "ask"
};

/** "Today", "Yesterday", or "Mon 24 Nov". */
function dayLabel(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((startOfDay(now) - startOfDay(date)) / 86_400_000);
  if (days === 0) {
    return "Today";
  }
  if (days === 1) {
    return "Yesterday";
  }
  return date.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
}

function splitList(text: string): string[] {
  return Array.from(new Set(text.split(",").map((item) => item.trim()).filter(Boolean)));
}

interface Draft {
  id: string | null;
  fields: TaskFields;
  body: string;
  autoRun: boolean;
  state: TaskState;
  runs: TaskRunRecord[];
  lastError: string | null;
  verifications: VerificationJobRecord[];
  images: TaskImageRef[];
}

/** Tasks view of the Library: PRDs listed by date, with an editor for fields and Markdown. */
const ACTIVE_STATES: readonly TaskState[] = ["queued", "running", "blocked", "retrying", "waiting_quota"];

export function TasksPanel({ repos, providers, onOpenSession }: TasksPanelProps) {
  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [stateFilter, setStateFilter] = useState<TaskState | "all">("all");
  const [labelFilter, setLabelFilter] = useState<string>("all");
  const [agentFilter, setAgentFilter] = useState<string>("all");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [labelsText, setLabelsText] = useState("");
  const [contextText, setContextText] = useState("");
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [uploadingImages, setUploadingImages] = useState(0);
  const [imageError, setImageError] = useState<string | null>(null);
  const [retryingDriveJobId, setRetryingDriveJobId] = useState<string | null>(null);
  const [lightboxImage, setLightboxImage] = useState<{ src: string; title: string; alt: string } | null>(null);
  const [lightboxVerifMedia, setLightboxVerifMedia] = useState<{
    kind: "image" | "video";
    src: string;
    title: string;
    driveUrl: string | null;
  } | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const [defaultAgentId, setDefaultAgentId] = useState<string>("");
  const [modelsByAgent, setModelsByAgent] = useState<Record<string, Array<{ value: string; name: string; description?: string }>>>({});
  const [skills, setSkills] = useState<SkillRecord[]>([]);

  useEffect(() => {
    const controller = new AbortController();
    void fetchSkills(controller.signal)
      .then(setSkills)
      .catch(() => {
        // Without the list the PRD's first line can still name a skill.
      });
    return () => controller.abort();
  }, []);

  // Model choices come from each agent's own model list (the same one the composer shows).
  useEffect(() => {
    const controller = new AbortController();
    void fetchAgentSettings(controller.signal)
      .then((settings) => setDefaultAgentId(settings.defaultProviderId))
      .catch(() => setDefaultAgentId(providers.find((provider) => provider.isDefault)?.id ?? ""));
    for (const provider of providers) {
      void fetchProviderCapabilities(provider.id, { signal: controller.signal })
        .then((caps) => setModelsByAgent((prev) => ({ ...prev, [provider.id]: modelChoices(caps.configOptions) })))
        .catch(() => {
          // Without a list the model can still be typed.
        });
    }
    return () => controller.abort();
  }, [providers]);

  const reload = useCallback(async () => {
    setTasks(await fetchTasks());
  }, []);

  useEffect(() => {
    void reload().catch((error: unknown) =>
      setMessage({ tone: "error", text: error instanceof Error ? error.message : "Couldn't load tasks" })
    );
  }, [reload]);

  // While tasks are queued or running, refresh their states (and the open task's run history).
  const hasActive = tasks.some((task) => ACTIVE_STATES.includes(task.state));
  const openId = draft?.id ?? null;
  useEffect(() => {
    if (!hasActive) {
      return;
    }
    const timer = window.setInterval(() => {
      void reload().catch(() => {});
      if (openId) {
        void fetchTask(openId)
          .then((loaded) =>
            setDraft((prev) =>
              prev && prev.id === openId
                ? { ...prev, state: loaded.task.state, autoRun: loaded.task.autoRun, runs: loaded.runs ?? [], lastError: loaded.task.lastError, verifications: loaded.verifications ?? [] }
                : prev
            )
          )
          .catch(() => {});
      }
    }, 5_000);
    return () => window.clearInterval(timer);
  }, [hasActive, openId, reload]);

  const allLabels = useMemo(() => Array.from(new Set(tasks.flatMap((task) => task.labels))).sort(), [tasks]);
  const filtered = tasks.filter(
    (task) =>
      (stateFilter === "all" || task.state === stateFilter) &&
      (labelFilter === "all" || task.labels.includes(labelFilter)) &&
      (agentFilter === "all" || (task.agent ?? "default") === agentFilter)
  );
  const groups = useMemo(() => {
    const byDay = new Map<string, TaskRecord[]>();
    for (const task of filtered) {
      const key = dayLabel(task.createdAt);
      byDay.set(key, [...(byDay.get(key) ?? []), task]);
    }
    return [...byDay.entries()];
  }, [filtered]);

  const loadDraft = (next: Draft) => {
    setDraft(next);
    setLabelsText(next.fields.labels.join(", "));
    setContextText(next.fields.context.join(", "));
    setDirty(false);
    setConfirmDelete(false);
    setMessage(null);
  };

  const guard = (action: () => void) => {
    if (dirty && typeof window !== "undefined" && !window.confirm("Discard unsaved changes to this task?")) {
      return;
    }
    action();
  };

  const openTask = (task: TaskRecord) =>
    guard(() => {
      void fetchTask(task.id)
        .then((loaded) => loadDraft({ id: loaded.task.id, fields: loaded.task, body: loaded.body, autoRun: loaded.task.autoRun, state: loaded.task.state, runs: loaded.runs ?? [], lastError: loaded.task.lastError, verifications: loaded.verifications ?? [], images: loaded.images ?? [] }))
        .catch((error: unknown) => setMessage({ tone: "error", text: error instanceof Error ? error.message : "Couldn't open task" }));
    });

  const newTask = () =>
    guard(() => {
      void fetchTaskTemplate()
        .then((template) => {
          const body = template.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").replace(/^\n+/, "");
          loadDraft({ id: null, fields: { ...EMPTY_FIELDS }, body, autoRun: false, state: "draft", runs: [], lastError: null, verifications: [], images: [] });
          setDirty(true);
        })
        .catch(() => loadDraft({ id: null, fields: { ...EMPTY_FIELDS }, body: "## Goal\n\n", autoRun: false, state: "draft", runs: [], lastError: null, verifications: [], images: [] }));
    });

  const downloadTemplate = async () => {
    try {
      const blob = new Blob([await fetchTaskTemplate()], { type: "text/markdown" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = "prd-template.md";
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (error) {
      setMessage({ tone: "error", text: error instanceof Error ? error.message : "Couldn't download the template" });
    }
  };

  const updateField = <K extends keyof TaskFields>(key: K, value: TaskFields[K]) => {
    setDraft((prev) => (prev ? { ...prev, fields: { ...prev.fields, [key]: value } } : prev));
    setDirty(true);
  };

  const toggleAutoRun = async (task: { id: string | null }, autoRun: boolean) => {
    if (!task.id) {
      setDraft((prev) => (prev ? { ...prev, autoRun } : prev));
      return;
    }
    try {
      const updated = await setTaskAutoRun(task.id, autoRun);
      setTasks((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
      setDraft((prev) => (prev && prev.id === updated.id ? { ...prev, autoRun: updated.autoRun, state: updated.state } : prev));
      // The runner may have started it already.
      void reload().catch(() => {});
    } catch (error) {
      setMessage({ tone: "error", text: error instanceof Error ? error.message : "Couldn't update the task" });
    }
  };

  const save = async () => {
    if (!draft) {
      return;
    }
    const fields: TaskFields = { ...draft.fields, labels: splitList(labelsText), context: splitList(contextText) };
    if (!fields.title.trim()) {
      setMessage({ tone: "error", text: "Give the task a title." });
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      const saved = draft.id
        ? await saveTask(draft.id, { fields, body: draft.body, images: draft.images.map((image) => image.name) })
        : await createTask({ fields, body: draft.body, images: draft.images.map((image) => image.name) });
      if (!draft.id && draft.autoRun) {
        await setTaskAutoRun(saved.task.id, true);
      }
      await reload();
      loadDraft({ id: saved.task.id, fields: saved.task, body: saved.body, autoRun: draft.autoRun || saved.task.autoRun, state: saved.task.state, runs: saved.runs ?? [], lastError: saved.task.lastError, verifications: saved.verifications ?? [], images: saved.images ?? [] });
      setMessage({
        tone: "ok",
        text:
          draft.state === "failed" && saved.task.state === "queued"
            ? `Saved to ${saved.task.path} and queued to run again.`
            : saved.task.state === "failed"
              ? `Saved to ${saved.task.path}. Press Retry to run it with these changes.`
              : `Saved to ${saved.task.path}`
      });
    } catch (error) {
      setMessage({ tone: "error", text: error instanceof Error ? error.message : "Couldn't save" });
    } finally {
      setBusy(false);
    }
  };

  const control = async (action: "stop" | "run") => {
    if (!draft?.id) {
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      const updated = action === "stop" ? await stopTask(draft.id) : await runTaskAgain(draft.id);
      const loaded = await fetchTask(updated.id);
      setDraft((prev) => (prev ? { ...prev, state: loaded.task.state, autoRun: loaded.task.autoRun, runs: loaded.runs ?? [], lastError: loaded.task.lastError, verifications: loaded.verifications ?? [] } : prev));
      await reload();
    } catch (error) {
      setMessage({ tone: "error", text: error instanceof Error ? error.message : "Couldn't update the task" });
    } finally {
      setBusy(false);
    }
  };

  /** Paste, drop or pick images: uploaded right away, saved with the task. */
  const addImages = async (files: readonly File[]) => {
    const images = files.filter((file) => file.type.startsWith("image/"));
    if (images.length === 0 || !draft) {
      return;
    }
    const room = MAX_TASK_IMAGES - draft.images.length - uploadingImages;
    if (room <= 0) {
      setImageError(`A task can have up to ${MAX_TASK_IMAGES} images.`);
      return;
    }
    setImageError(images.length > room ? `Only ${room} more image${room === 1 ? "" : "s"} fit (max ${MAX_TASK_IMAGES}).` : null);
    for (const file of images.slice(0, room)) {
      setUploadingImages((count) => count + 1);
      try {
        const uploaded = await uploadTaskImage(file, file.name || "pasted-image.png");
        setDraft((prev) =>
          prev && !prev.images.some((image) => image.name === uploaded.name)
            ? { ...prev, images: [...prev.images, uploaded] }
            : prev
        );
        setDirty(true);
      } catch (error) {
        setImageError(error instanceof Error ? error.message : "Couldn't upload the image");
      } finally {
        setUploadingImages((count) => count - 1);
      }
    }
  };

  const removeImage = (name: string) => {
    setDraft((prev) => (prev ? { ...prev, images: prev.images.filter((image) => image.name !== name) } : prev));
    setImageError(null);
    setDirty(true);
  };

  const retryDriveUpload = async (jobId: string) => {
    setRetryingDriveJobId(jobId);
    setMessage(null);
    try {
      const updatedJob = await retryVerificationDriveUpload(jobId);
      setDraft((prev) =>
        prev
          ? {
              ...prev,
              verifications: prev.verifications.map((item) => (item.id === updatedJob.id ? updatedJob : item))
            }
          : prev
      );
    } catch (error) {
      setMessage({ tone: "error", text: error instanceof Error ? error.message : "Couldn't retry Google Drive upload" });
    } finally {
      setRetryingDriveJobId(null);
    }
  };

  const remove = async () => {
    if (!draft?.id) {
      return;
    }
    setBusy(true);
    try {
      await deleteTask(draft.id);
      setDraft(null);
      setDirty(false);
      await reload();
    } catch (error) {
      setMessage({ tone: "error", text: error instanceof Error ? error.message : "Couldn't delete" });
    } finally {
      setBusy(false);
      setConfirmDelete(false);
    }
  };

  const modelOptions = (() => {
    if (!draft) {
      return [];
    }
    const options = modelsByAgent[draft.fields.agent ?? defaultAgentId] ?? [];
    const current = draft.fields.model;
    // Keep a model set in an uploaded PRD visible even when the agent doesn't list it.
    return current && !options.some((option) => option.value === current) ? [...options, { value: current, name: current }] : options;
  })();

  // The PRD's first line (`/skill`) is the setting; the picker only edits that line.
  const taskSkill = draft ? (parseLeadingSlashCommand(draft.body)?.name ?? "") : "";
  const skillOptions = (() => {
    if (!draft) {
      return [];
    }
    const agent = draft.fields.agent ?? defaultAgentId;
    const names = skills
      .filter((skill) => skill.enabled && (skill.providers.includes("*") || skill.providers.includes(agent)))
      .map((skill) => skill.name)
      .sort((a, b) => a.localeCompare(b));
    // Keep a command typed into the PRD visible even when it isn't an installed skill.
    return taskSkill && !names.includes(taskSkill) ? [...names, taskSkill] : names;
  })();

  const suggested = draft ? suggestTaskAutonomy({ repo: draft.fields.repo, context: splitList(contextText) }, draft.body) : "ask";
  const selectClass =
    "min-h-9 rounded-lg border border-zinc-700 bg-zinc-950 px-2 text-xs text-zinc-100 focus:border-sky-500 focus:outline-none";
  const inputClass =
    "min-h-9 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 text-base text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none sm:text-xs";

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={newTask}
          className="min-h-9 rounded-lg border border-sky-500 bg-sky-500 px-3 text-xs font-semibold text-zinc-950 transition hover:border-sky-400 hover:bg-sky-400"
        >
          + New task
        </button>
        <button
          type="button"
          onClick={() => void downloadTemplate()}
          className="min-h-9 rounded-lg border border-zinc-700 bg-zinc-900 px-3 text-xs text-zinc-200 hover:border-zinc-500"
        >
          Download template
        </button>
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          <select aria-label="Filter by state" value={stateFilter} onChange={(e) => setStateFilter(e.target.value as TaskState | "all")} className={selectClass}>
            <option value="all">All states</option>
            {(Object.keys(TASK_STATE_LABELS) as TaskState[]).map((state) => (
              <option key={state} value={state}>{TASK_STATE_LABELS[state]}</option>
            ))}
          </select>
          <select aria-label="Filter by label" value={labelFilter} onChange={(e) => setLabelFilter(e.target.value)} className={selectClass}>
            <option value="all">All labels</option>
            {allLabels.map((label) => (
              <option key={label} value={label}>{label}</option>
            ))}
          </select>
          <select aria-label="Filter by agent" value={agentFilter} onChange={(e) => setAgentFilter(e.target.value)} className={selectClass}>
            <option value="all">All agents</option>
            <option value="default">Default agent</option>
            {providers.map((provider) => (
              <option key={provider.id} value={provider.id}>{provider.displayName}</option>
            ))}
          </select>
        </div>
      </div>

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <div aria-label="Tasks" className="flex min-h-0 flex-col gap-3 overflow-y-auto rounded-xl border border-zinc-800 bg-zinc-950/60 p-2">
          {groups.length === 0 ? (
            <p className="px-2 py-4 text-xs text-zinc-400">
              {tasks.length === 0 ? "No tasks yet. Create one or upload a filled-in template." : "No tasks match these filters."}
            </p>
          ) : (
            groups.map(([day, items]) => (
              <div key={day} className="flex flex-col gap-1.5">
                <h3 className="px-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">{day}</h3>
                {items.map((task) => (
                  <div
                    key={task.id}
                    className={`flex flex-col gap-1.5 rounded-lg border p-2.5 text-xs transition ${
                      draft?.id === task.id ? "border-sky-500/50 bg-sky-500/5" : "border-zinc-800 bg-zinc-900/70 hover:border-zinc-700"
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <button type="button" onClick={() => openTask(task)} className="min-w-0 flex-1 truncate text-left font-medium text-zinc-100">
                        {task.title}
                      </button>
                      <TaskStateChip state={task.state} />
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-mono text-[10px] text-zinc-400">
                        {(providers.find((p) => p.id === task.agent)?.displayName ?? "Default agent").replace(/\s*\(.*\)$/, "")}
                        {task.repo ? ` · ${task.repo}` : ""}
                      </span>
                      {task.labels.map((label) => (
                        <span key={label} className="rounded border border-zinc-700 bg-zinc-950 px-1.5 py-0.5 text-[10px] text-zinc-300">{label}</span>
                      ))}
                    </div>
                    <label className="inline-flex min-h-8 w-fit cursor-pointer items-center gap-2 text-[11px] text-zinc-300">
                      <input
                        type="checkbox"
                        checked={task.autoRun}
                        onChange={(e) => void toggleAutoRun(task, e.target.checked)}
                        className="h-4 w-4 accent-sky-400"
                      />
                      Run automatically
                    </label>
                  </div>
                ))}
              </div>
            ))
          )}
        </div>

        <div className="flex min-h-0 flex-col gap-2 overflow-y-auto rounded-xl border border-zinc-800 bg-zinc-950/60 p-3">
          {!draft ? (
            <p className="m-auto max-w-xs text-center text-xs text-zinc-400">
              Select a task to edit it, or create a new one from the template.
            </p>
          ) : (
            <form
              aria-label="Task editor"
              onSubmit={(e) => {
                e.preventDefault();
                void save();
              }}
              className="flex flex-col gap-2.5"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] uppercase tracking-wider text-zinc-400">{draft.id ? "Edit task" : "New task"}</span>
                <div className="flex items-center gap-2">
                  {draft.id && ACTIVE_STATES.includes(draft.state) && (
                    <button type="button" disabled={busy} onClick={() => void control("stop")} className="min-h-8 rounded-lg border border-rose-500/40 px-2.5 text-[11px] text-rose-200 hover:bg-rose-500/10">
                      Stop
                    </button>
                  )}
                  {draft.id && (draft.state === "done" || draft.state === "failed" || draft.state === "cancelled") && (
                    <button type="button" disabled={busy} onClick={() => void control("run")} className="min-h-8 rounded-lg border border-sky-500/40 px-2.5 text-[11px] text-sky-200 hover:bg-sky-500/10">
                      {draft.state === "done" ? "Run again" : "Retry"}
                    </button>
                  )}
                  <TaskStateChip state={draft.state} />
                </div>
              </div>
              {draft.lastError && draft.state === "failed" && (
                <p role="alert" className="rounded-lg border border-rose-500/30 bg-rose-500/5 px-2.5 py-1.5 text-[11px] text-rose-200">
                  <span className="font-semibold">Last run failed:</span> {draft.lastError}
                </p>
              )}
              {draft.lastError && (draft.state === "retrying" || draft.state === "waiting_quota") && (
                <p role="status" className="rounded-lg border border-amber-500/30 bg-amber-500/5 px-2.5 py-1.5 text-[11px] text-amber-200">
                  {draft.lastError}
                </p>
              )}
              <label className="flex flex-col gap-1 text-[11px] text-zinc-400">
                Title
                <input aria-label="Task title" value={draft.fields.title} onChange={(e) => updateField("title", e.target.value)} placeholder="What should the agent build?" className={inputClass} />
              </label>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <label className="flex flex-col gap-1 text-[11px] text-zinc-400">
                  Agent
                  <select
                    aria-label="Task agent"
                    value={draft.fields.agent ?? ""}
                    onChange={(e) => {
                      const agent = e.target.value || null;
                      const choices = modelsByAgent[agent ?? defaultAgentId] ?? [];
                      setDraft((prev) =>
                        prev
                          ? {
                              ...prev,
                              fields: {
                                ...prev.fields,
                                agent,
                                // A model belongs to one agent: drop it when the new agent doesn't have it.
                                model: prev.fields.model && choices.some((choice) => choice.value === prev.fields.model) ? prev.fields.model : null
                              }
                            }
                          : prev
                      );
                      setDirty(true);
                    }}
                    className={selectClass}
                  >
                    <option value="">
                      Default agent{defaultAgentId ? ` (${(providers.find((p) => p.id === defaultAgentId)?.displayName ?? defaultAgentId).replace(/\s*\(.*\)$/, "")})` : ""}
                    </option>
                    {providers.map((provider) => (
                      <option key={provider.id} value={provider.id}>{provider.displayName}</option>
                    ))}
                  </select>
                </label>
                <label className="flex flex-col gap-1 text-[11px] text-zinc-400">
                  Model (optional)
                  {modelOptions.length > 0 ? (
                    <select aria-label="Task model" value={selectValue(draft.fields.model)} onChange={(e) => updateField("model", e.target.value || null)} className={selectClass}>
                      <option value="">{defaultChoiceLabel(modelOptions, "Agent default")}</option>
                      {groupModelChoices(withoutAgentDefault(modelOptions)).map((group) => (
                        <optgroup key={group.label} label={group.label}>
                          {group.choices.map((option) => (
                            <option key={option.value} value={option.value}>{option.name}</option>
                          ))}
                        </optgroup>
                      ))}
                    </select>
                  ) : (
                    <input aria-label="Task model" value={draft.fields.model ?? ""} onChange={(e) => updateField("model", e.target.value.trim() || null)} placeholder="Agent default" className={inputClass} />
                  )}
                </label>
                <label className="flex flex-col gap-1 text-[11px] text-zinc-400">
                  Repository
                  <select aria-label="Task repository" value={draft.fields.repo ?? ""} onChange={(e) => updateField("repo", e.target.value || null)} className={selectClass}>
                    <option value="">Choose a repository</option>
                    {repos.map((repo) => (
                      <option key={repo.name} value={repo.name}>{repo.name}</option>
                    ))}
                  </select>
                </label>
                <label className="flex flex-col gap-1 text-[11px] text-zinc-400">
                  Branch (optional)
                  <input aria-label="Task branch" value={draft.fields.branch ?? ""} onChange={(e) => updateField("branch", e.target.value.trim() || null)} placeholder="task/<name>" className={inputClass} />
                </label>
                <label className="flex flex-col gap-1 text-[11px] text-zinc-400">
                  Labels (comma separated)
                  <input aria-label="Task labels" list="task-label-suggestions" value={labelsText} onChange={(e) => { setLabelsText(e.target.value); setDirty(true); }} placeholder="frontend, cv" className={inputClass} />
                  <datalist id="task-label-suggestions">
                    {allLabels.map((label) => <option key={label} value={label} />)}
                  </datalist>
                </label>
                <label className="flex flex-col gap-1 text-[11px] text-zinc-400">
                  Read-only context (comma separated)
                  <input aria-label="Task context" value={contextText} onChange={(e) => { setContextText(e.target.value); setDirty(true); }} placeholder="context/employment hero" className={inputClass} />
                </label>
                <label className="flex flex-col gap-1 text-[11px] text-zinc-400">
                  Verify when done
                  <select aria-label="Task verification" value={draft.fields.verify} onChange={(e) => updateField("verify", e.target.value as TaskVerify)} className={selectClass}>
                    <option value="none">No verification</option>
                    <option value="screenshots">Tests + screenshots</option>
                    <option value="video">Tests + screenshots + video</option>
                  </select>
                </label>
                <label className="flex flex-col gap-1 text-[11px] text-zinc-400">
                  Approvals while you&apos;re away
                  <select aria-label="Task autonomy" value={draft.fields.autonomy} onChange={(e) => updateField("autonomy", e.target.value as TaskAutonomy)} className={selectClass}>
                    <option value="ask">Ask me (push notification)</option>
                    <option value="auto_edits">Auto-approve file edits</option>
                    <option value="full">Full auto</option>
                  </select>
                  {suggested !== draft.fields.autonomy && draft.fields.autonomy !== "full" && (
                    <button type="button" onClick={() => updateField("autonomy", suggested)} className="w-fit text-left text-[10px] text-sky-300 hover:underline">
                      Suggested: {suggested === "auto_edits" ? "Auto-approve file edits" : "Ask me"}
                    </button>
                  )}
                </label>
                <label className="flex flex-col gap-1 text-[11px] text-zinc-400 sm:col-span-2">
                  Run with skill (optional)
                  <select
                    aria-label="Task skill"
                    value={taskSkill}
                    onChange={(e) => {
                      const name = e.target.value || null;
                      setDraft((prev) => (prev ? { ...prev, body: setLeadingSlashCommand(prev.body, name) } : prev));
                      setDirty(true);
                    }}
                    className={selectClass}
                  >
                    <option value="">No skill</option>
                    {skillOptions.map((name) => (
                      <option key={name} value={name}>/{name}</option>
                    ))}
                  </select>
                  <span className="text-[10px] text-zinc-500">
                    Puts <code>/skill</code> on the PRD&apos;s first line. It runs as if you typed it, including skills only you can start. A skill that asks you questions waits for your answers.
                  </span>
                </label>
              </div>
              <div className="flex flex-col gap-1 text-[11px] text-zinc-400">
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="task-prd-body">PRD (Markdown)</label>
                  <button
                    type="button"
                    onClick={() => imageInputRef.current?.click()}
                    disabled={draft.images.length + uploadingImages >= MAX_TASK_IMAGES}
                    className="inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 text-[11px] text-zinc-200 transition hover:border-zinc-500 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <ImageIcon className="h-3.5 w-3.5" />
                    Add image
                  </button>
                  <input
                    ref={imageInputRef}
                    type="file"
                    accept="image/*"
                    multiple
                    hidden
                    aria-label="Add images to the PRD"
                    onChange={(e) => {
                      void addImages(Array.from(e.target.files ?? []));
                      e.target.value = "";
                    }}
                  />
                </div>
                {(draft.images.length > 0 || uploadingImages > 0) && (
                  <div aria-label="PRD images" className="flex max-h-32 flex-wrap gap-2 overflow-y-auto">
                    {draft.images.map((image) => (
                      <div
                        key={image.name}
                        className="relative flex items-center gap-2 rounded-xl border border-zinc-700/80 bg-zinc-950/90 p-1.5 pr-7 text-[11px]"
                      >
                        <button
                          type="button"
                          aria-label={`Inspect PRD image ${image.name}`}
                          onClick={() =>
                            setLightboxImage({
                              src: image.url,
                              title: image.name,
                              alt: `PRD image ${image.name}`
                            })
                          }
                          className="h-11 w-11 shrink-0 cursor-zoom-in overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950 transition hover:border-sky-400/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
                        >
                          <img src={image.url} alt={`PRD image ${image.name}`} className="h-full w-full object-cover" />
                        </button>
                        <div className="flex min-w-0 max-w-36 flex-col">
                          <span className="truncate font-medium text-zinc-200">{image.name}</span>
                          {image.sizeBytes !== undefined && (
                            <span className="font-mono text-[10px] text-zinc-400">{formatBytesCompact(image.sizeBytes)}</span>
                          )}
                        </div>
                        <button
                          type="button"
                          aria-label={`Remove ${image.name}`}
                          onClick={() => removeImage(image.name)}
                          className="absolute top-1 right-1 flex h-5 w-5 cursor-pointer items-center justify-center rounded-full bg-zinc-800/90 text-zinc-300 transition hover:bg-zinc-700 hover:text-white"
                        >
                          <XIcon className="h-3 w-3" />
                        </button>
                      </div>
                    ))}
                    {uploadingImages > 0 && (
                      <div className="flex items-center gap-2 rounded-xl border border-dashed border-zinc-700 p-1.5 px-3 text-[10px] text-sky-300">
                        Uploading {uploadingImages}…
                      </div>
                    )}
                  </div>
                )}
                {imageError && <p role="status" className="text-[11px] text-amber-300">{imageError}</p>}
                <textarea
                  id="task-prd-body"
                  aria-label="Task description"
                  value={draft.body}
                  onPaste={(e) => {
                    const files = Array.from(e.clipboardData.files).filter((file) => file.type.startsWith("image/"));
                    if (files.length > 0) {
                      e.preventDefault();
                      void addImages(files);
                    }
                  }}
                  onDragOver={(e) => {
                    if (Array.from(e.dataTransfer.items).some((item) => item.type.startsWith("image/"))) {
                      e.preventDefault();
                    }
                  }}
                  onDrop={(e) => {
                    const files = Array.from(e.dataTransfer.files).filter((file) => file.type.startsWith("image/"));
                    if (files.length > 0) {
                      e.preventDefault();
                      void addImages(files);
                    }
                  }}
                  onChange={(e) => {
                    setDraft((prev) => (prev ? { ...prev, body: e.target.value } : prev));
                    setDirty(true);
                  }}
                  rows={16}
                  spellCheck
                  className="min-h-64 w-full resize-y rounded-lg border border-zinc-700 bg-[#0c0c0e] p-3 font-mono text-[13px] leading-relaxed text-zinc-100 focus:border-sky-500 focus:outline-none sm:text-xs"
                />
                <p className="text-[10px] text-zinc-500">Paste or drop screenshots here (up to {MAX_TASK_IMAGES}); the agent gets them with the task.</p>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="inline-flex min-h-9 cursor-pointer items-center gap-2 text-xs text-zinc-200">
                  <input type="checkbox" checked={draft.autoRun} onChange={(e) => void toggleAutoRun(draft, e.target.checked)} className="h-4 w-4 accent-sky-400" />
                  Run automatically
                </label>
                <div className="flex items-center gap-2">
                  {draft.id &&
                    (confirmDelete ? (
                      <>
                        <button type="button" disabled={busy} onClick={() => void remove()} className="min-h-9 rounded-lg bg-rose-600 px-3 text-xs font-semibold text-white hover:bg-rose-500">
                          Confirm delete
                        </button>
                        <button type="button" onClick={() => setConfirmDelete(false)} className="min-h-9 rounded-lg px-2 text-xs text-zinc-300">
                          Cancel
                        </button>
                      </>
                    ) : (
                      <button type="button" onClick={() => setConfirmDelete(true)} className="min-h-9 rounded-lg px-3 text-xs text-rose-300 hover:bg-rose-500/10">
                        Delete
                      </button>
                    ))}
                  <button type="submit" disabled={busy || (!dirty && Boolean(draft.id))} className="min-h-9 rounded-lg bg-zinc-100 px-4 text-xs font-semibold text-zinc-950 hover:bg-white disabled:opacity-50">
                    {busy ? "Saving…" : draft.id ? "Save" : "Create task"}
                  </button>
                </div>
              </div>
              {message && (
                <p role={message.tone === "error" ? "alert" : "status"} className={`text-[11px] ${message.tone === "error" ? "text-rose-300" : "text-emerald-300"}`}>
                  {message.text}
                </p>
              )}
              {draft.verifications.length > 0 && (
                <section aria-label="Verification" className="flex flex-col gap-2 border-t border-zinc-800 pt-2.5">
                  <h3 className="text-[11px] uppercase tracking-wider text-zinc-400">Verification</h3>
                  {draft.verifications.slice(0, 3).map((job) => (
                    <div key={job.id} className="flex flex-col gap-1.5 rounded-lg border border-zinc-800 bg-[#111113] p-2.5 text-[11px]">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className={job.state === "passed" ? "text-emerald-300" : job.state === "queued" || job.state === "running" ? "text-sky-300" : "text-rose-300"}>
                          {job.state === "passed" ? "Passed" : job.state === "failed" ? "Failed" : job.state === "error" ? "Couldn't run" : job.state === "running" ? "Running…" : "Queued"}
                          {job.commitSha ? ` · ${job.commitSha.slice(0, 7)}` : ""}
                        </span>
                        <span className="font-mono text-zinc-500">{new Date(job.createdAt).toLocaleString()}</span>
                      </div>
                      {job.error && <p className="text-rose-300">{job.error}</p>}
                      {job.steps.length > 0 && (
                        <div className="flex flex-wrap gap-1">
                          {job.steps.map((step, idx) => (
                            <span
                              key={`${step.name}-${idx}`}
                              className={`rounded border px-1.5 py-0.5 text-[10px] ${
                                step.status === "passed"
                                  ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                                  : step.status === "failed"
                                    ? "border-rose-500/40 bg-rose-500/10 text-rose-200"
                                    : "border-zinc-700 bg-zinc-900 text-zinc-400"
                              }`}
                            >
                              {step.name}: {step.status}
                            </span>
                          ))}
                        </div>
                      )}
                      {job.media.length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {job.media.map((media) =>
                            media.kind === "screenshot" ? (
                              <button
                                key={media.id}
                                type="button"
                                aria-label={`Inspect screenshot ${media.filename}`}
                                title={media.filename}
                                onClick={() =>
                                  setLightboxVerifMedia({
                                    kind: "image",
                                    src: media.url,
                                    title: media.filename,
                                    driveUrl: media.driveUrl
                                  })
                                }
                                className="cursor-zoom-in overflow-hidden rounded border border-zinc-800 bg-zinc-950 transition hover:border-sky-400/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
                              >
                                <img src={media.url} alt={media.filename} loading="lazy" className="h-16 w-24 object-cover object-top" />
                              </button>
                            ) : (
                              <button
                                key={media.id}
                                type="button"
                                aria-label={`Play recording ${media.filename}`}
                                title={media.filename}
                                onClick={() =>
                                  setLightboxVerifMedia({
                                    kind: "video",
                                    src: media.url,
                                    title: media.filename,
                                    driveUrl: media.driveUrl
                                  })
                                }
                                className="inline-flex h-16 cursor-pointer items-center rounded border border-zinc-800 bg-zinc-950 px-2 text-sky-300 transition hover:border-sky-400/70 hover:text-sky-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
                              >
                                ▶ Recording
                              </button>
                            )
                          )}
                        </div>
                      )}
                      {(job.driveFolderUrl || job.driveStatus === "failed" || job.driveStatus === "partial" || job.driveStatus === "not_configured") && (
                        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-800/70 pt-1.5 text-[10px]">
                          {job.driveFolderUrl ? (
                            <a href={job.driveFolderUrl} target="_blank" rel="noreferrer" className="text-sky-300 hover:underline">
                              Google Drive folder
                            </a>
                          ) : job.driveStatus === "not_configured" ? (
                            <span className="text-zinc-500">Local only (Google Drive not configured)</span>
                          ) : (
                            <span className="text-amber-300">{job.driveError ?? "Google Drive upload failed"}</span>
                          )}
                          {(job.driveStatus === "failed" || job.driveStatus === "partial") && (
                            <button
                              type="button"
                              disabled={retryingDriveJobId === job.id}
                              onClick={() => void retryDriveUpload(job.id)}
                              className="rounded border border-zinc-700 px-2 py-0.5 text-zinc-200 hover:bg-zinc-800 disabled:opacity-50"
                            >
                              {retryingDriveJobId === job.id ? "Retrying…" : "Retry Drive upload"}
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  ))}
                </section>
              )}
              {draft.runs.length > 0 && (
                <section aria-label="Run history" className="flex flex-col gap-1.5 border-t border-zinc-800 pt-2.5">
                  <h3 className="text-[11px] uppercase tracking-wider text-zinc-400">Run history</h3>
                  {draft.runs.map((run) => (
                    <div key={run.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-[#111113] px-2.5 py-1.5 text-[11px]">
                      <span className="flex min-w-0 items-center gap-2">
                        <span className="font-mono text-zinc-500">#{run.attempt}</span>
                        <TaskStateChip state={run.state} />
                        <span className="min-w-0 truncate text-zinc-300">{run.summary ?? run.error ?? new Date(run.startedAt).toLocaleString()}</span>
                      </span>
                      {run.sessionId && onOpenSession && (
                        <button type="button" onClick={() => onOpenSession(run.sessionId!)} className="shrink-0 text-sky-300 hover:underline">
                          Open session
                        </button>
                      )}
                    </div>
                  ))}
                </section>
              )}
            </form>
          )}
          {!draft && message && (
            <p role="alert" className="text-[11px] text-rose-300">{message.text}</p>
          )}
        </div>
      </div>
      {lightboxImage && (
        <Suspense fallback={null}>
          <LazyMediaLightbox
            open
            onClose={() => setLightboxImage(null)}
            title={lightboxImage.title}
            ariaLabel={`Image preview: ${lightboxImage.title}`}
            media={{ kind: "image", src: lightboxImage.src, alt: lightboxImage.alt }}
            onDownload={() => downloadImage(lightboxImage.src, lightboxImage.title)}
            downloadLabel="Download image"
          />
        </Suspense>
      )}
      {lightboxVerifMedia && (
        <Suspense fallback={null}>
          <LazyVerificationMediaLightbox
            open
            onClose={() => setLightboxVerifMedia(null)}
            title={lightboxVerifMedia.title}
            driveUrl={lightboxVerifMedia.driveUrl}
            media={
              lightboxVerifMedia.kind === "video"
                ? { kind: "video", src: lightboxVerifMedia.src, filename: lightboxVerifMedia.title }
                : { kind: "image", src: lightboxVerifMedia.src, alt: lightboxVerifMedia.title }
            }
            onDownload={() => downloadImage(lightboxVerifMedia.src, lightboxVerifMedia.title)}
          />
        </Suspense>
      )}
    </div>
  );
}
