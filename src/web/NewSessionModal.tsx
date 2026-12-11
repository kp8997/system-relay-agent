import { lazy, Suspense, useEffect, useState } from "react";
import {
  defaultChoiceLabel,
  groupModelChoices,
  selectValue,
  withoutAgentDefault
} from "./modelLabels.js";
import {
  isOrchestratorModelId,
  type AcpConfigOptionChoice,
  type AttachedResource,
  type ProviderSummary,
  type ReasoningEffort,
  type RepoSummary,
  type SessionMode
} from "../shared/chat.js";
import type { MemorySearchHit } from "../shared/memory.js";
import { searchMemory } from "./chatClient.js";
import { DrawerSheet } from "./DrawerSheet.js";
import { IconButton } from "./IconButton.js";
import { BrainIcon, XIcon } from "./icons.js";
import { isSameResource, ResourceChips } from "./ResourceChips.js";

const ResourcePicker = lazy(() =>
  import("./ResourcePicker.js").then((mod) => ({ default: mod.ResourcePicker }))
);

export interface NewSessionModalProps {
  open: boolean;
  repos: readonly RepoSummary[];
  providers: readonly ProviderSummary[];
  selectedRepo: string;
  onChangeSelectedRepo: (repo: string) => void;
  sessionTitle: string;
  onChangeSessionTitle: (title: string) => void;
  selectedProviderId: string;
  onChangeProviderId: (providerId: string) => void;
  draftMode: SessionMode;
  onChangeDraftMode: (mode: SessionMode) => void;
  draftModel: string;
  onChangeDraftModel: (model: string) => void;
  draftEffort: ReasoningEffort | "";
  onChangeDraftEffort: (effort: ReasoningEffort | "") => void;
  modelChoices: readonly AcpConfigOptionChoice[];
  effortChoices: readonly AcpConfigOptionChoice[];
  isOrchestratorSelected?: boolean;
  orchestratorSummary?: string;
  draftAttachments: readonly AttachedResource[];
  onAttachDraft: (resource: AttachedResource) => void;
  onRemoveDraft: (resource: AttachedResource) => void;
  draftAutoBrief?: boolean;
  onChangeDraftAutoBrief?: (next: boolean) => void;
  canCreateSession: boolean;
  isCreatingSession: boolean;
  errorMessage?: string | null;
  onOpenAddRepo?: () => void;
  onCreateSession: () => Promise<boolean>;
  onClose: () => void;
}

/**
 * Focused New Conversation modal triggered by the header `+` button so the left sidebar
 * can dedicate full vertical space to browsing sessions and resources.
 */
export function NewSessionModal({
  open,
  repos,
  providers,
  selectedRepo,
  onChangeSelectedRepo,
  sessionTitle,
  onChangeSessionTitle,
  selectedProviderId,
  onChangeProviderId,
  draftMode,
  onChangeDraftMode,
  draftModel,
  onChangeDraftModel,
  draftEffort,
  onChangeDraftEffort,
  modelChoices,
  effortChoices,
  isOrchestratorSelected = false,
  orchestratorSummary,
  draftAttachments,
  onAttachDraft,
  onRemoveDraft,
  draftAutoBrief = false,
  onChangeDraftAutoBrief,
  canCreateSession,
  isCreatingSession,
  errorMessage = null,
  onOpenAddRepo,
  onCreateSession,
  onClose
}: NewSessionModalProps) {
  const [showDraftPicker, setShowDraftPicker] = useState(false);
  const [suggestedHits, setSuggestedHits] = useState<MemorySearchHit[]>([]);

  useEffect(() => {
    if (!open || sessionTitle.trim().length < 3) {
      setSuggestedHits([]);
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void searchMemory(
        {
          query: sessionTitle.trim(),
          scope: "brain",
          repo: selectedRepo || null,
          limit: 3
        },
        controller.signal
      )
        .then((res) => {
          if (controller.signal.aborted) return;
          setSuggestedHits(
            res.hits.filter((h) => h.status === "active" && Boolean(h.filePath)).slice(0, 3)
          );
        })
        .catch(() => {
          if (!controller.signal.aborted) setSuggestedHits([]);
        });
    }, 280);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [open, sessionTitle, selectedRepo]);

  const effectiveDraftMode: SessionMode = selectedRepo === "" ? "plan" : draftMode;

  const handleSubmit = async () => {
    const created = await onCreateSession();
    if (created) {
      setShowDraftPicker(false);
      onClose();
    }
  };

  return (
    <DrawerSheet
      open={open}
      onClose={onClose}
      ariaLabel="New conversation"
      maxWidthClass="lg:max-w-lg"
      escapePriority={200}
    >
      <header className="flex items-center justify-between gap-2 border-b border-zinc-800 pb-3">
        <div>
          <h2 className="text-sm font-semibold text-zinc-100">New Conversation</h2>
          <p className="text-[11px] text-zinc-400">
            Choose a primary repository or attach read-only context folders and documents.
          </p>
        </div>
        <IconButton
          label="Close new conversation dialog"
          tooltip="Close"
          onClick={onClose}
        >
          <XIcon />
        </IconButton>
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-0.5">
        {errorMessage && (
          <div
            role="alert"
            className="rounded-xl border border-rose-500/40 bg-rose-950/30 px-3 py-2 text-xs text-rose-200"
          >
            {errorMessage}
          </div>
        )}

        <div className="flex flex-col gap-1">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor="repo-select" className="text-[11px] font-medium text-zinc-400">
              Target Repository
            </label>
            {onOpenAddRepo && (
              <button
                type="button"
                onClick={onOpenAddRepo}
                className="text-[11px] font-medium text-sky-400 transition hover:text-sky-300 focus-visible:ring-2 focus-visible:ring-sky-400"
              >
                + Clone / Init Repo
              </button>
            )}
          </div>
          <select
            id="repo-select"
            value={selectedRepo}
            onChange={(e) => {
              const next = e.target.value;
              onChangeSelectedRepo(next);
              if (next === "") {
                onChangeDraftMode("plan");
              }
            }}
            className="min-h-11 w-full rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-base text-zinc-100 focus:border-sky-500 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-9 sm:text-xs"
          >
            <option value="">None (Read-Only Context/Docs)</option>
            {repos.map((repo) => (
              <option key={repo.name} value={repo.name}>
                {repo.name}
              </option>
            ))}
          </select>
        </div>

        <div className="flex flex-col gap-1">
          <label htmlFor="session-title" className="text-[11px] font-medium text-zinc-400">
            Session Title
          </label>
          <input
            id="session-title"
            type="text"
            value={sessionTitle}
            onChange={(e) => onChangeSessionTitle(e.target.value)}
            placeholder="Optional session title"
            className="min-h-11 w-full rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-base text-zinc-100 placeholder:text-zinc-400 focus:border-sky-500 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-9 sm:text-xs"
          />
        </div>

        <div className="grid grid-cols-2 gap-2">
          <div className="flex flex-col gap-1">
            <label htmlFor="new-model-select" className="text-[11px] font-medium text-zinc-400">
              Model
            </label>
            <select
              id="new-model-select"
              value={selectValue(draftModel)}
              onChange={(e) => {
                const nextModel = e.target.value;
                onChangeDraftModel(nextModel);
                if (isOrchestratorModelId(nextModel)) {
                  onChangeDraftEffort("");
                }
              }}
              className="min-h-11 w-full rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-1.5 text-base text-zinc-100 focus:border-sky-500 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-9 sm:text-xs"
            >
              <option value="">{defaultChoiceLabel(modelChoices, "Default model")}</option>
              {groupModelChoices(withoutAgentDefault(modelChoices)).map((group) => (
                <optgroup key={group.label} label={group.label}>
                  {group.choices.map((choice) => (
                    <option key={choice.value} value={choice.value}>
                      {choice.name}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </div>

          <div className="flex flex-col gap-1">
            {isOrchestratorSelected ? (
              <>
                <span className="text-[11px] font-medium text-zinc-400">Orchestrator</span>
                <div className="flex min-h-11 flex-col justify-center rounded-lg border border-zinc-800 bg-zinc-900/70 px-2.5 py-1.5 text-xs text-zinc-300 sm:min-h-9">
                  <span className="truncate font-medium text-zinc-200">
                    {orchestratorSummary || "Plan: Neon High · Exec: Hydrogen Medium"}
                  </span>
                  <span className="text-[10px] text-zinc-500">Adjust in composer or Settings</span>
                </div>
              </>
            ) : (
              <>
                <label htmlFor="new-effort-select" className="text-[11px] font-medium text-zinc-400">
                  Effort
                </label>
                <select
                  id="new-effort-select"
                  value={selectValue(draftEffort)}
                  onChange={(e) => onChangeDraftEffort(e.target.value as ReasoningEffort | "")}
                  className="min-h-11 w-full rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-1.5 text-base text-zinc-100 focus:border-sky-500 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-9 sm:text-xs"
                >
                  <option value="">{defaultChoiceLabel(effortChoices, "Default effort")}</option>
                  {withoutAgentDefault(effortChoices).map((choice) => (
                    <option key={choice.value} value={choice.value}>
                      {choice.name}
                    </option>
                  ))}
                </select>
              </>
            )}
          </div>
        </div>

        {providers.length > 1 && (
          <div className="flex flex-col gap-1">
            <label htmlFor="provider-select" className="text-[11px] font-medium text-zinc-400">
              Agent
            </label>
            <select
              id="provider-select"
              value={selectedProviderId}
              onChange={(e) => onChangeProviderId(e.target.value)}
              className="min-h-11 w-full rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-base text-zinc-100 focus:border-sky-500 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-9 sm:text-xs"
            >
              {providers.map((provider) => (
                <option key={provider.id} value={provider.id}>
                  {provider.displayName}
                </option>
              ))}
            </select>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
          <div
            className="inline-flex rounded-lg border border-zinc-800 bg-zinc-900 p-0.5"
            role="group"
            aria-label="New session mode"
          >
            <button
              type="button"
              aria-pressed={effectiveDraftMode === "plan"}
              onClick={() => onChangeDraftMode("plan")}
              className={`min-h-10 rounded-md px-2.5 py-1 text-[11px] font-medium transition focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-8 ${
                effectiveDraftMode === "plan"
                  ? "bg-sky-500/20 text-sky-200"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              Plan
            </button>
            <button
              type="button"
              aria-pressed={effectiveDraftMode === "execute"}
              disabled={selectedRepo === ""}
              onClick={() => onChangeDraftMode("execute")}
              className={`min-h-10 rounded-md px-2.5 py-1 text-[11px] font-medium transition focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-not-allowed disabled:opacity-40 sm:min-h-8 ${
                effectiveDraftMode === "execute"
                  ? "bg-emerald-500/20 text-emerald-200"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              Execute
            </button>
          </div>

          <button
            type="button"
            onClick={() => setShowDraftPicker((prev) => !prev)}
            className="min-h-10 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-[11px] font-medium text-zinc-300 transition hover:border-zinc-600 hover:text-zinc-100 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-9"
          >
            + Attach Folder / File
          </button>
        </div>

        <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-zinc-800/80 bg-zinc-900/60 px-2.5 py-2 text-xs text-zinc-300 select-none">
          <input
            type="checkbox"
            checked={draftAutoBrief}
            onChange={(e) => onChangeDraftAutoBrief?.(e.target.checked)}
            aria-label="Auto-brief from Brain"
            className="h-4 w-4 rounded border-zinc-700 bg-zinc-950 text-sky-500 focus:ring-sky-400"
          />
          <span className="inline-flex items-center gap-1.5">
            <BrainIcon className="h-3.5 w-3.5 text-sky-400" />
            <span>Auto-brief from Brain on turn 1</span>
          </span>
        </label>

        {suggestedHits.length > 0 && (
          <div
            data-testid="suggested-memory-chips"
            className="flex flex-col gap-1.5 rounded-xl border border-sky-500/25 bg-sky-950/20 p-2.5"
          >
            <div className="flex items-center gap-1.5 text-[11px] font-medium text-sky-200">
              <BrainIcon className="h-3.5 w-3.5" />
              <span>Suggested Memory</span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {suggestedHits.map((hit) => {
                const resource: AttachedResource = {
                  zone: "uploaded_documents",
                  path: hit.filePath!,
                  kind: "file"
                };
                const attached = draftAttachments.some((item) => isSameResource(item, resource));
                return (
                  <button
                    key={hit.id}
                    type="button"
                    disabled={attached}
                    onClick={() => onAttachDraft(resource)}
                    className={`inline-flex min-h-8 items-center gap-1 rounded-lg border px-2 py-1 text-[11px] transition ${
                      attached
                        ? "border-emerald-500/40 bg-emerald-950/30 text-emerald-200 opacity-75"
                        : "border-sky-500/40 bg-zinc-900 text-zinc-200 hover:border-sky-400 hover:text-white"
                    }`}
                  >
                    <span>{attached ? "✓" : "+"}</span>
                    <span className="max-w-[14rem] truncate">{hit.title}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <ResourceChips resources={draftAttachments} onRemove={onRemoveDraft} />

        {showDraftPicker && (
          <Suspense fallback={null}>
            <ResourcePicker
              attachedResources={draftAttachments}
              onAttach={onAttachDraft}
              onClose={() => setShowDraftPicker(false)}
            />
          </Suspense>
        )}
      </div>

      <footer className="border-t border-zinc-800 pt-3">
        <button
          type="button"
          onClick={() => void handleSubmit()}
          disabled={!canCreateSession}
          className="min-h-11 w-full rounded-xl bg-zinc-100 px-4 py-2 text-xs font-semibold text-zinc-950 transition hover:bg-white focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {isCreatingSession ? "Creating…" : "New Session"}
        </button>
      </footer>
    </DrawerSheet>
  );
}
