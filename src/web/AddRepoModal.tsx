import { type FormEvent, useState } from "react";
import type { RepoSummary } from "../shared/chat.js";
import { cloneGitHubRepo, initGitHubRepo } from "./chatClient.js";
import { DrawerSheet } from "./DrawerSheet.js";
import { IconButton } from "./IconButton.js";
import { XIcon } from "./icons.js";

export interface AddRepoModalProps {
  open: boolean;
  onRepoAdded: (repo: RepoSummary) => Promise<void> | void;
  onClose: () => void;
}

type AddRepoTab = "clone" | "init";

export function AddRepoModal({ open, onRepoAdded, onClose }: AddRepoModalProps) {
  const [tab, setTab] = useState<AddRepoTab>("clone");
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Clone form state
  const [cloneUrl, setCloneUrl] = useState<string>("");
  const [cloneRepoName, setCloneRepoName] = useState<string>("");
  const [cloneBranch, setCloneBranch] = useState<string>("");

  // Init form state
  const [initRepoName, setInitRepoName] = useState<string>("");
  const [defaultBranch, setDefaultBranch] = useState<string>("main");
  const [createGitHubRepo, setCreateGitHubRepo] = useState<boolean>(true);
  const [privateRepo, setPrivateRepo] = useState<boolean>(true);
  const [description, setDescription] = useState<string>("");
  const [remoteUrl, setRemoteUrl] = useState<string>("");
  const [initialCommit, setInitialCommit] = useState<boolean>(true);
  const [pushInitial, setPushInitial] = useState<boolean>(true);
  const [confirmingPush, setConfirmingPush] = useState<boolean>(false);

  const resetAndClose = () => {
    setErrorMessage(null);
    setConfirmingPush(false);
    onClose();
  };

  const handleCloneSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!cloneUrl.trim() || submitting) {
      return;
    }
    setSubmitting(true);
    setErrorMessage(null);
    try {
      const res = await cloneGitHubRepo({
        url: cloneUrl.trim(),
        ...(cloneRepoName.trim() ? { repoName: cloneRepoName.trim() } : {}),
        ...(cloneBranch.trim() ? { branch: cloneBranch.trim() } : {})
      });
      await onRepoAdded(res.repo);
      setCloneUrl("");
      setCloneRepoName("");
      setCloneBranch("");
      resetAndClose();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to clone repository");
    } finally {
      setSubmitting(false);
    }
  };

  const canPushInitial =
    initialCommit && (createGitHubRepo || Boolean(remoteUrl.trim()));

  const executeInit = async (confirmedTier2: boolean) => {
    if (!initRepoName.trim() || submitting) {
      return;
    }
    setSubmitting(true);
    setErrorMessage(null);
    try {
      const res = await initGitHubRepo({
        repoName: initRepoName.trim(),
        defaultBranch: defaultBranch.trim() || "main",
        createGitHubRepo,
        privateRepo,
        ...(description.trim() ? { description: description.trim() } : {}),
        ...(!createGitHubRepo && remoteUrl.trim() ? { remoteUrl: remoteUrl.trim() } : {}),
        initialCommit,
        pushInitial: canPushInitial && pushInitial,
        ...(canPushInitial && pushInitial ? { confirmTier2: confirmedTier2 } : {})
      });
      await onRepoAdded(res.repo);
      setInitRepoName("");
      setDescription("");
      setRemoteUrl("");
      setConfirmingPush(false);
      resetAndClose();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to initialize repository");
    } finally {
      setSubmitting(false);
    }
  };

  const handleInitSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!initRepoName.trim() || submitting) {
      return;
    }
    if (canPushInitial && pushInitial && !confirmingPush) {
      setConfirmingPush(true);
      return;
    }
    await executeInit(true);
  };

  return (
    <DrawerSheet
      open={open}
      onClose={resetAndClose}
      ariaLabel="Add repository"
      maxWidthClass="lg:max-w-lg"
      escapePriority={220}
    >
      <header className="flex items-center justify-between gap-2 border-b border-zinc-800 pb-3">
        <div>
          <h2 className="text-sm font-semibold text-zinc-100">Add Repository</h2>
          <p className="text-[11px] text-zinc-400">
            Clone an existing GitHub repository or initialize a new one in your workspace.
          </p>
        </div>
        <IconButton label="Close add repository dialog" tooltip="Close" onClick={resetAndClose}>
          <XIcon />
        </IconButton>
      </header>

      <div
        className="grid grid-cols-2 rounded-lg border border-zinc-800 bg-zinc-900 p-0.5"
        role="tablist"
        aria-label="Repository action"
      >
        <button
          type="button"
          role="tab"
          aria-selected={tab === "clone"}
          onClick={() => {
            setTab("clone");
            setErrorMessage(null);
            setConfirmingPush(false);
          }}
          className={`min-h-10 rounded-md px-3 py-1.5 text-xs font-medium transition focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-8 ${
            tab === "clone"
              ? "bg-sky-500/20 text-sky-200"
              : "text-zinc-400 hover:text-zinc-200"
          }`}
        >
          Clone from GitHub
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "init"}
          onClick={() => {
            setTab("init");
            setErrorMessage(null);
            setConfirmingPush(false);
          }}
          className={`min-h-10 rounded-md px-3 py-1.5 text-xs font-medium transition focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-8 ${
            tab === "init"
              ? "bg-emerald-500/20 text-emerald-200"
              : "text-zinc-400 hover:text-zinc-200"
          }`}
        >
          Initialize New Repo
        </button>
      </div>

      {errorMessage && (
        <div
          role="alert"
          className="rounded-xl border border-rose-500/40 bg-rose-950/30 px-3 py-2 text-xs text-rose-200"
        >
          {errorMessage}
        </div>
      )}

      {tab === "clone" ? (
        <form onSubmit={(e) => void handleCloneSubmit(e)} className="flex min-h-0 flex-1 flex-col gap-3">
          <div className="flex flex-col gap-1">
            <label htmlFor="clone-repo-url" className="text-[11px] font-medium text-zinc-400">
              GitHub Repository URL or owner/repo
            </label>
            <input
              id="clone-repo-url"
              type="text"
              required
              value={cloneUrl}
              onChange={(e) => setCloneUrl(e.target.value)}
              placeholder="https://github.com/owner/repo or owner/repo"
              className="min-h-11 w-full rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-base text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-9 sm:text-xs"
            />
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <label htmlFor="clone-repo-name" className="text-[11px] font-medium text-zinc-400">
                Local Folder Name (optional)
              </label>
              <input
                id="clone-repo-name"
                type="text"
                value={cloneRepoName}
                onChange={(e) => setCloneRepoName(e.target.value)}
                placeholder="Defaults to repo name"
                className="min-h-11 w-full rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-base text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-9 sm:text-xs"
              />
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="clone-repo-branch" className="text-[11px] font-medium text-zinc-400">
                Branch (optional)
              </label>
              <input
                id="clone-repo-branch"
                type="text"
                value={cloneBranch}
                onChange={(e) => setCloneBranch(e.target.value)}
                placeholder="Default branch"
                className="min-h-11 w-full rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-base text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-9 sm:text-xs"
              />
            </div>
          </div>

          <footer className="mt-auto border-t border-zinc-800 pt-3">
            <button
              type="submit"
              disabled={!cloneUrl.trim() || submitting}
              className="min-h-11 w-full rounded-xl bg-zinc-100 px-4 py-2 text-xs font-semibold text-zinc-950 transition hover:bg-white focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {submitting ? "Cloning…" : "Clone Repository"}
            </button>
          </footer>
        </form>
      ) : (
        <form onSubmit={(e) => void handleInitSubmit(e)} className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-0.5">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <label htmlFor="init-repo-name" className="text-[11px] font-medium text-zinc-400">
                Repository Name
              </label>
              <input
                id="init-repo-name"
                type="text"
                required
                value={initRepoName}
                onChange={(e) => {
                  setInitRepoName(e.target.value);
                  setConfirmingPush(false);
                }}
                placeholder="my-new-project"
                className="min-h-11 w-full rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-base text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-9 sm:text-xs"
              />
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="init-default-branch" className="text-[11px] font-medium text-zinc-400">
                Default Branch
              </label>
              <input
                id="init-default-branch"
                type="text"
                value={defaultBranch}
                onChange={(e) => {
                  setDefaultBranch(e.target.value);
                  setConfirmingPush(false);
                }}
                placeholder="main"
                className="min-h-11 w-full rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-base text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-9 sm:text-xs"
              />
            </div>
          </div>

          <label className="flex min-h-10 cursor-pointer items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900/60 px-3 py-2 text-xs text-zinc-200">
            <input
              type="checkbox"
              checked={createGitHubRepo}
              onChange={(e) => {
                setCreateGitHubRepo(e.target.checked);
                setConfirmingPush(false);
              }}
              className="h-4 w-4 rounded border-zinc-700 bg-zinc-950 text-sky-500"
            />
            <span>Create repository on GitHub automatically</span>
          </label>

          {createGitHubRepo ? (
            <div className="flex flex-col gap-2 rounded-lg border border-zinc-800/80 bg-zinc-900/40 p-2.5">
              <label className="flex cursor-pointer items-center gap-2 text-xs text-zinc-200">
                <input
                  type="checkbox"
                  checked={privateRepo}
                  onChange={(e) => setPrivateRepo(e.target.checked)}
                  className="h-4 w-4 rounded border-zinc-700 bg-zinc-950 text-sky-500"
                />
                <span>Private repository</span>
              </label>
              <div className="flex flex-col gap-1">
                <label htmlFor="init-repo-description" className="text-[11px] font-medium text-zinc-400">
                  Description (optional)
                </label>
                <input
                  id="init-repo-description"
                  type="text"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="Short repository description"
                  className="min-h-11 w-full rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-base text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-9 sm:text-xs"
                />
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-1">
              <label htmlFor="init-remote-url" className="text-[11px] font-medium text-zinc-400">
                Existing GitHub HTTPS Remote URL (optional)
              </label>
              <input
                id="init-remote-url"
                type="text"
                value={remoteUrl}
                onChange={(e) => {
                  setRemoteUrl(e.target.value);
                  setConfirmingPush(false);
                }}
                placeholder="https://github.com/owner/repo.git"
                className="min-h-11 w-full rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-base text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-9 sm:text-xs"
              />
            </div>
          )}

          <div className="flex flex-col gap-1.5">
            <label className="flex cursor-pointer items-center gap-2 text-xs text-zinc-300">
              <input
                type="checkbox"
                checked={initialCommit}
                onChange={(e) => {
                  setInitialCommit(e.target.checked);
                  if (!e.target.checked) {
                    setPushInitial(false);
                    setConfirmingPush(false);
                  }
                }}
                className="h-4 w-4 rounded border-zinc-700 bg-zinc-950 text-sky-500"
              />
              <span>Create initial README.md commit</span>
            </label>

            <label
              className={`flex items-center gap-2 text-xs ${
                canPushInitial ? "cursor-pointer text-zinc-300" : "cursor-not-allowed text-zinc-500"
              }`}
            >
              <input
                type="checkbox"
                disabled={!canPushInitial}
                checked={canPushInitial && pushInitial}
                onChange={(e) => {
                  setPushInitial(e.target.checked);
                  setConfirmingPush(false);
                }}
                className="h-4 w-4 rounded border-zinc-700 bg-zinc-950 text-sky-500"
              />
              <span>Push initial commit to origin</span>
            </label>
          </div>

          {confirmingPush && (
            <div
              role="status"
              className="rounded-xl border border-amber-500/40 bg-amber-950/30 px-3 py-2 text-xs text-amber-200"
            >
              Tier-2 confirmation: this will create the repository and push the initial commit to GitHub.
            </div>
          )}

          <footer className="mt-auto border-t border-zinc-800 pt-3">
            <button
              type="submit"
              disabled={!initRepoName.trim() || submitting}
              className="min-h-11 w-full rounded-xl bg-zinc-100 px-4 py-2 text-xs font-semibold text-zinc-950 transition hover:bg-white focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {submitting
                ? "Initializing…"
                : confirmingPush
                  ? "Confirm & Push Initial Commit"
                  : "Initialize Repository"}
            </button>
          </footer>
        </form>
      )}
    </DrawerSheet>
  );
}
