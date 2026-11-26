import { type FormEvent, useCallback, useEffect, useState } from "react";
import type {
  GitCommitResponse,
  GitHubBrokerStatusResponse,
  GitPushResponse,
  GitRepoStatusResponse,
  UpsertPullRequestResponse
} from "../shared/chat.js";
import {
  commitRepoChanges,
  fetchGitHubBrokerStatus,
  pushRepoBranch,
  upsertRepoPullRequest
} from "./chatClient.js";

export interface GitHubActionSheetProps {
  repoName: string;
  isTurnActive: boolean;
  hasLocalChanges: boolean;
  onStatusUpdated: (nextStatus: GitRepoStatusResponse) => void;
}

type PendingTier2Action = "commit" | "push" | "pr" | null;

export function GitHubActionSheet({
  repoName,
  isTurnActive,
  hasLocalChanges,
  onStatusUpdated
}: GitHubActionSheetProps) {
  const [brokerStatus, setBrokerStatus] = useState<GitHubBrokerStatusResponse | null>(null);
  const [loadingStatus, setLoadingStatus] = useState<boolean>(false);
  const [busyAction, setBusyAction] = useState<PendingTier2Action>(null);
  const [confirmingAction, setConfirmingAction] = useState<PendingTier2Action>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [commitMessage, setCommitMessage] = useState<string>("");
  const [commitResult, setCommitResult] = useState<GitCommitResponse | null>(null);

  const [pushRemote, setPushRemote] = useState<string>("origin");
  const [pushResult, setPushResult] = useState<GitPushResponse | null>(null);

  const [prTitle, setPrTitle] = useState<string>("");
  const [prBase, setPrBase] = useState<string>("main");
  const [prBody, setPrBody] = useState<string>("");
  const [prDraft, setPrDraft] = useState<boolean>(false);
  const [prResult, setPrResult] = useState<UpsertPullRequestResponse | null>(null);

  const loadBrokerStatus = useCallback(
    async (signal?: AbortSignal) => {
      setLoadingStatus(true);
      setErrorMessage(null);
      try {
        const res = await fetchGitHubBrokerStatus(repoName, signal);
        if (!signal?.aborted) {
          setBrokerStatus(res);
        }
      } catch (error) {
        if (signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) {
          return;
        }
        setErrorMessage(
          error instanceof Error ? error.message : "Failed to load GitHub broker status"
        );
      } finally {
        if (!signal?.aborted) {
          setLoadingStatus(false);
        }
      }
    },
    [repoName]
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadBrokerStatus(controller.signal);
    return () => {
      controller.abort();
    };
  }, [loadBrokerStatus]);

  const handleConfirmCommit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!commitMessage.trim() || busyAction || isTurnActive) {
      return;
    }
    setBusyAction("commit");
    setErrorMessage(null);
    try {
      const res = await commitRepoChanges(repoName, {
        message: commitMessage.trim(),
        confirmTier2: true
      });
      setCommitResult(res);
      setCommitMessage("");
      setConfirmingAction(null);
      onStatusUpdated(res.status);
      await loadBrokerStatus();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to commit changes");
    } finally {
      setBusyAction(null);
    }
  };

  const handleConfirmPush = async () => {
    if (busyAction || isTurnActive) {
      return;
    }
    setBusyAction("push");
    setErrorMessage(null);
    try {
      const res = await pushRepoBranch(repoName, {
        remote: pushRemote.trim() || "origin",
        setUpstream: true,
        confirmTier2: true
      });
      setPushResult(res);
      setConfirmingAction(null);
      onStatusUpdated(res.status);
      await loadBrokerStatus();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to push branch");
    } finally {
      setBusyAction(null);
    }
  };

  const handleConfirmPr = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!prTitle.trim() || busyAction || isTurnActive) {
      return;
    }
    setBusyAction("pr");
    setErrorMessage(null);
    try {
      const res = await upsertRepoPullRequest(repoName, {
        title: prTitle.trim(),
        body: prBody,
        base: prBase.trim() || "main",
        draft: prDraft,
        confirmTier2: true
      });
      setPrResult(res);
      setConfirmingAction(null);
      await loadBrokerStatus();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to open/update Pull Request");
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div
      aria-label="Commit, Push & Pull Request Broker"
      className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-1 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-950/70 px-3 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-slate-200">
            Branch: {brokerStatus?.branch ?? "Detached HEAD"}
          </span>
          {brokerStatus?.githubRepo && (
            <span className="rounded border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-[11px] text-slate-300">
              {brokerStatus.githubRepo.owner}/{brokerStatus.githubRepo.repo}
            </span>
          )}
        </div>
        <span
          className={`rounded-full border px-2 py-0.5 text-[11px] ${
            brokerStatus?.configured
              ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-200"
              : "border-amber-500/40 bg-amber-500/15 text-amber-200"
          }`}
        >
          {loadingStatus
            ? "Checking PAT…"
            : brokerStatus?.configured
              ? "Host GITHUB_PAT configured"
              : "Host GITHUB_PAT not configured"}
        </span>
      </div>

      {errorMessage && (
        <div
          role="alert"
          className="rounded-xl border border-rose-500/40 bg-rose-950/40 px-3 py-2 text-xs text-rose-200"
        >
          {errorMessage}
        </div>
      )}

      {/* Commit changes */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setConfirmingAction("commit");
        }}
        className="flex flex-col gap-2 rounded-xl border border-slate-800 bg-slate-950/70 p-3"
      >
        <div className="font-semibold text-slate-200">1. Stage & Commit Safe Changes (Tier 2)</div>
        <input
          type="text"
          aria-label="Commit message"
          placeholder="feat: describe verified changes"
          value={commitMessage}
          disabled={isTurnActive || busyAction !== null}
          onChange={(e) => setCommitMessage(e.target.value)}
          className="min-h-9 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs text-slate-100 placeholder:text-slate-500 focus:border-emerald-500 focus:outline-none"
        />
        {confirmingAction === "commit" ? (
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-950/25 p-2">
            <span className="flex-1 text-amber-200">
              Confirm Tier-2 commit with message &ldquo;{commitMessage.trim()}&rdquo;?
            </span>
            <button
              type="button"
              disabled={busyAction !== null || isTurnActive}
              onClick={() => void handleConfirmCommit()}
              className="min-h-8 rounded-lg bg-amber-500 px-3 py-1 font-semibold text-slate-950 hover:bg-amber-400 disabled:opacity-40"
            >
              {busyAction === "commit" ? "Committing…" : "Confirm Tier-2 Commit"}
            </button>
            <button
              type="button"
              onClick={() => setConfirmingAction(null)}
              className="min-h-8 rounded-lg border border-slate-700 px-2.5 py-1 text-slate-300"
            >
              Cancel
            </button>
          </div>
        ) : (
          <div className="flex justify-end">
            <button
              type="submit"
              disabled={!hasLocalChanges || !commitMessage.trim() || isTurnActive || busyAction !== null}
              className="min-h-9 rounded-lg border border-amber-500/40 bg-amber-500/15 px-3 py-1.5 font-medium text-amber-200 hover:bg-amber-500/25 disabled:cursor-not-allowed disabled:opacity-40"
            >
              Commit Changes
            </button>
          </div>
        )}
        {commitResult && (
          <p className="font-mono text-[11px] text-emerald-300">
            Committed {commitResult.shortHash}: {commitResult.message}
          </p>
        )}
      </form>

      {/* Push branch */}
      <div className="flex flex-col gap-2 rounded-xl border border-slate-800 bg-slate-950/70 p-3">
        <div className="font-semibold text-slate-200">2. Push Branch (Tier 2 Host Broker)</div>
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="text"
            aria-label="Git remote name"
            value={pushRemote}
            disabled={isTurnActive || busyAction !== null}
            onChange={(e) => setPushRemote(e.target.value)}
            className="min-h-9 w-28 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 font-mono text-xs text-slate-100"
          />
          {confirmingAction === "push" ? (
            <div className="flex flex-1 flex-wrap items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-950/25 p-2">
              <span className="flex-1 text-amber-200">
                Push {brokerStatus?.branch ?? "branch"} to {pushRemote || "origin"}?
              </span>
              <button
                type="button"
                disabled={busyAction !== null || isTurnActive}
                onClick={() => void handleConfirmPush()}
                className="min-h-8 rounded-lg bg-amber-500 px-3 py-1 font-semibold text-slate-950 hover:bg-amber-400"
              >
                {busyAction === "push" ? "Pushing…" : "Confirm Tier-2 Push"}
              </button>
              <button
                type="button"
                onClick={() => setConfirmingAction(null)}
                className="min-h-8 rounded-lg border border-slate-700 px-2.5 py-1 text-slate-300"
              >
                Cancel
              </button>
            </div>
          ) : (
            <button
              type="button"
              disabled={!brokerStatus?.canPush || isTurnActive || busyAction !== null}
              onClick={() => setConfirmingAction("push")}
              className="min-h-9 rounded-lg border border-amber-500/40 bg-amber-500/15 px-3 py-1.5 font-medium text-amber-200 hover:bg-amber-500/25 disabled:cursor-not-allowed disabled:opacity-40"
            >
              Push Branch
            </button>
          )}
        </div>
        {pushResult && (
          <p className="font-mono text-[11px] text-emerald-300">
            Pushed {pushResult.branch} → {pushResult.remote}
          </p>
        )}
      </div>

      {/* Create / update Pull Request */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setConfirmingAction("pr");
        }}
        className="flex flex-col gap-2 rounded-xl border border-slate-800 bg-slate-950/70 p-3"
      >
        <div className="font-semibold text-slate-200">3. Open / Update GitHub Pull Request (Tier 2)</div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_9rem]">
          <input
            type="text"
            aria-label="Pull Request title"
            placeholder="PR title"
            value={prTitle}
            disabled={isTurnActive || busyAction !== null}
            onChange={(e) => setPrTitle(e.target.value)}
            className="min-h-9 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs text-slate-100 placeholder:text-slate-500"
          />
          <input
            type="text"
            aria-label="Pull Request base branch"
            placeholder="Base (main)"
            value={prBase}
            disabled={isTurnActive || busyAction !== null}
            onChange={(e) => setPrBase(e.target.value)}
            className="min-h-9 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 font-mono text-xs text-slate-100"
          />
        </div>
        <textarea
          rows={3}
          aria-label="Pull Request description"
          placeholder="Optional PR summary…"
          value={prBody}
          disabled={isTurnActive || busyAction !== null}
          onChange={(e) => setPrBody(e.target.value)}
          className="rounded-lg border border-slate-700 bg-slate-900 p-2 text-xs text-slate-100 placeholder:text-slate-500"
        />
        <label className="inline-flex items-center gap-2 text-xs text-slate-300">
          <input
            type="checkbox"
            checked={prDraft}
            onChange={(e) => setPrDraft(e.target.checked)}
          />
          <span>Create as Draft PR</span>
        </label>

        {confirmingAction === "pr" ? (
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-950/25 p-2">
            <span className="flex-1 text-amber-200">
              Confirm Tier-2 GitHub PR &ldquo;{prTitle.trim()}&rdquo; ({brokerStatus?.branch} → {prBase || "main"})?
            </span>
            <button
              type="button"
              disabled={busyAction !== null || isTurnActive}
              onClick={() => void handleConfirmPr()}
              className="min-h-8 rounded-lg bg-amber-500 px-3 py-1 font-semibold text-slate-950 hover:bg-amber-400"
            >
              {busyAction === "pr" ? "Submitting PR…" : "Confirm Tier-2 PR"}
            </button>
            <button
              type="button"
              onClick={() => setConfirmingAction(null)}
              className="min-h-8 rounded-lg border border-slate-700 px-2.5 py-1 text-slate-300"
            >
              Cancel
            </button>
          </div>
        ) : (
          <div className="flex justify-end">
            <button
              type="submit"
              disabled={
                !brokerStatus?.canCreatePr || !prTitle.trim() || isTurnActive || busyAction !== null
              }
              className="min-h-9 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-1.5 font-medium text-emerald-200 hover:bg-emerald-500/25 disabled:cursor-not-allowed disabled:opacity-40"
            >
              Open / Update PR
            </button>
          </div>
        )}

        {prResult && (
          <div className="rounded-lg border border-emerald-500/40 bg-emerald-950/30 px-2.5 py-2 text-emerald-200">
            Pull Request #{prResult.pullRequest.number} ({prResult.action}):{" "}
            <a
              href={prResult.pullRequest.htmlUrl}
              target="_blank"
              rel="noreferrer"
              className="underline"
            >
              {prResult.pullRequest.title}
            </a>
          </div>
        )}
      </form>
    </div>
  );
}
