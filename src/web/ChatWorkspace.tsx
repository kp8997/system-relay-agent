import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import type { ChatMessage, RepoSummary, SessionEvent, SessionRecord } from "../shared/chat.js";
import {
  createSession,
  fetchRepos,
  fetchSessionDetail,
  fetchSessions,
  sendSessionMessage,
  subscribeToSessionEvents
} from "./chatClient.js";

const INITIAL_SSE_RECONNECT_DELAY_MS = 250;
const MAX_SSE_RECONNECT_DELAY_MS = 10_000;

function upsertMessage(existing: ChatMessage[], incoming: ChatMessage): ChatMessage[] {
  if (existing.some((msg) => msg.id === incoming.id)) {
    return existing;
  }
  return [...existing, incoming];
}

function mergeMessages(existing: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  const byId = new Map<string, ChatMessage>();
  for (const msg of incoming) {
    byId.set(msg.id, msg);
  }
  for (const msg of existing) {
    if (!byId.has(msg.id)) {
      byId.set(msg.id, msg);
    }
  }
  return Array.from(byId.values());
}

function waitWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function ChatWorkspace() {
  const [repos, setRepos] = useState<RepoSummary[]>([]);
  const [selectedRepo, setSelectedRepo] = useState<string>("");
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [sessionTitleInput, setSessionTitleInput] = useState<string>("");
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [streamingText, setStreamingText] = useState<string>("");
  const [promptInput, setPromptInput] = useState<string>("");
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const [turnError, setTurnError] = useState<string | null>(null);
  const [isCreatingSession, setIsCreatingSession] = useState<boolean>(false);
  const [isSending, setIsSending] = useState<boolean>(false);
  const lastEventIdRef = useRef<number>(0);
  const activeSessionIdRef = useRef<string | null>(null);
  activeSessionIdRef.current = activeSessionId;

  const loadWorkspaceLists = useCallback(async (signal?: AbortSignal) => {
    try {
      const [repoList, sessionList] = await Promise.all([
        fetchRepos(signal),
        fetchSessions(signal)
      ]);
      if (signal?.aborted) {
        return;
      }
      setRepos(repoList);
      setSessions(sessionList);
      setSelectedRepo((current) => {
        if (current && repoList.some((r) => r.name === current)) {
          return current;
        }
        return repoList[0]?.name ?? "";
      });
    } catch (error) {
      if (signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) {
        return;
      }
      setWorkspaceError(error instanceof Error ? error.message : "Failed to load workspace");
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadWorkspaceLists(controller.signal);
    return () => {
      controller.abort();
    };
  }, [loadWorkspaceLists]);

  useEffect(() => {
    if (!activeSessionId) {
      setMessages([]);
      setStreamingText("");
      setTurnError(null);
      setIsSending(false);
      lastEventIdRef.current = 0;
      return;
    }

    const controller = new AbortController();
    const seenEventIds = new Set<number>();
    let detailLatestEventId = 0;
    let detailCompletedAssistantTurn = false;
    let highestAppliedLiveEventId = 0;

    lastEventIdRef.current = 0;
    setMessages([]);
    setTurnError(null);
    setStreamingText("");
    setIsSending(false);

    const handleSessionEvent = (event: SessionEvent) => {
      if (seenEventIds.has(event.id)) {
        return;
      }
      seenEventIds.add(event.id);
      lastEventIdRef.current = Math.max(lastEventIdRef.current, event.id);
      highestAppliedLiveEventId = Math.max(highestAppliedLiveEventId, event.id);
      const isHistoricalAlreadyLoaded =
        detailCompletedAssistantTurn && event.id <= detailLatestEventId;

      if (event.type === "user_message") {
        setMessages((prev) => upsertMessage(prev, event.payload.message));
      } else if (event.type === "assistant_delta") {
        if (!isHistoricalAlreadyLoaded) {
          setStreamingText((prev) => prev + event.payload.delta);
        }
      } else if (event.type === "turn_done") {
        setStreamingText("");
        setTurnError(null);
        setMessages((prev) => upsertMessage(prev, event.payload.message));
        setIsSending(false);
      } else if (event.type === "turn_error") {
        setStreamingText("");
        if (!isHistoricalAlreadyLoaded) {
          setTurnError(event.payload.error);
        }
        setIsSending(false);
      }
    };

    void (async () => {
      try {
        const detail = await fetchSessionDetail(activeSessionId, controller.signal);
        if (controller.signal.aborted) {
          return;
        }
        detailLatestEventId = detail.latestEventId ?? 0;
        detailCompletedAssistantTurn = detail.messages.at(-1)?.role === "assistant";
        lastEventIdRef.current = Math.max(lastEventIdRef.current, detailLatestEventId);
        setMessages((prev) => mergeMessages(prev, detail.messages));
        if (detailCompletedAssistantTurn && highestAppliedLiveEventId <= detailLatestEventId) {
          setStreamingText("");
        }
      } catch (error) {
        if (
          controller.signal.aborted ||
          (error instanceof DOMException && error.name === "AbortError")
        ) {
          return;
        }
        setTurnError(error instanceof Error ? error.message : "Failed to load session");
      }
    })();

    void (async () => {
      let reconnectAttempt = 0;
      let hadStreamConnectionError = false;

      while (!controller.signal.aborted) {
        let streamError: Error | null = null;
        await subscribeToSessionEvents({
          sessionId: activeSessionId,
          afterEventId: lastEventIdRef.current,
          signal: controller.signal,
          onEvent: (event) => {
            reconnectAttempt = 0;
            if (hadStreamConnectionError) {
              hadStreamConnectionError = false;
              setTurnError(null);
            }
            handleSessionEvent(event);
          },
          onError: (err) => {
            streamError = err;
          }
        });

        if (controller.signal.aborted) {
          break;
        }

        if (streamError) {
          hadStreamConnectionError = true;
          setTurnError((current) => current ?? streamError!.message);
        }

        const delayMs = Math.min(
          INITIAL_SSE_RECONNECT_DELAY_MS * 2 ** reconnectAttempt,
          MAX_SSE_RECONNECT_DELAY_MS
        );
        reconnectAttempt = Math.min(reconnectAttempt + 1, 10);
        await waitWithAbort(delayMs, controller.signal);
      }
    })();

    return () => {
      controller.abort();
    };
  }, [activeSessionId]);

  const handleCreateSession = async () => {
    if (!selectedRepo || isCreatingSession) {
      return;
    }
    setWorkspaceError(null);
    setIsCreatingSession(true);
    try {
      const created = await createSession({
        repoName: selectedRepo,
        title: sessionTitleInput.trim() || undefined
      });
      setSessionTitleInput("");
      setSessions((prev) => [created, ...prev.filter((s) => s.id !== created.id)]);
      setActiveSessionId(created.id);
    } catch (error) {
      setWorkspaceError(error instanceof Error ? error.message : "Failed to create session");
    } finally {
      setIsCreatingSession(false);
    }
  };

  const handleSubmitPrompt = async (event: FormEvent) => {
    event.preventDefault();
    const content = promptInput.trim();
    if (!activeSessionId || !content || isSending) {
      return;
    }

    const targetSessionId = activeSessionId;
    setTurnError(null);
    setStreamingText("");
    setIsSending(true);
    setPromptInput("");

    try {
      const result = await sendSessionMessage(targetSessionId, content);
      if (activeSessionIdRef.current !== targetSessionId) {
        return;
      }
      setMessages((prev) =>
        upsertMessage(upsertMessage(prev, result.userMessage), result.assistantMessage)
      );
      setStreamingText("");
    } catch (error) {
      if (activeSessionIdRef.current !== targetSessionId) {
        return;
      }
      const message = error instanceof Error ? error.message : "Failed to run turn";
      setTurnError((current) => current ?? message);
    } finally {
      if (activeSessionIdRef.current === targetSessionId) {
        setIsSending(false);
      }
    }
  };

  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;

  return (
    <section className="flex flex-col gap-5 rounded-2xl border border-slate-800 bg-slate-900/60 p-5">
      <div className="flex flex-wrap items-end gap-3">
        <div className="flex min-w-44 flex-1 flex-col gap-1.5">
          <label htmlFor="repo-select" className="text-xs font-medium text-slate-300">
            Repository
          </label>
          <select
            id="repo-select"
            value={selectedRepo}
            onChange={(e) => setSelectedRepo(e.target.value)}
            disabled={repos.length === 0}
            className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 focus:border-emerald-500 focus:outline-none"
          >
            {repos.length === 0 ? (
              <option value="">No Git repositories found</option>
            ) : (
              repos.map((repo) => (
                <option key={repo.name} value={repo.name}>
                  {repo.name}
                </option>
              ))
            )}
          </select>
        </div>

        <div className="flex min-w-44 flex-1 flex-col gap-1.5">
          <label htmlFor="session-title" className="text-xs font-medium text-slate-300">
            Session Title
          </label>
          <input
            id="session-title"
            type="text"
            value={sessionTitleInput}
            onChange={(e) => setSessionTitleInput(e.target.value)}
            placeholder="Optional session title"
            className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-emerald-500 focus:outline-none"
          />
        </div>

        <button
          type="button"
          onClick={() => void handleCreateSession()}
          disabled={!selectedRepo || isCreatingSession}
          className="rounded-xl bg-emerald-500 px-4 py-2 text-sm font-medium text-slate-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {isCreatingSession ? "Creating…" : "New Session"}
        </button>
      </div>

      {workspaceError && (
        <div
          role="alert"
          className="rounded-xl border border-rose-500/40 bg-rose-950/30 px-4 py-3 text-sm text-rose-200"
        >
          {workspaceError}
        </div>
      )}

      <div className="flex flex-col gap-2">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
          Sessions
        </h2>
        {sessions.length === 0 ? (
          <p className="text-sm text-slate-400">
            No sessions yet. Select a repository and create a session to begin.
          </p>
        ) : (
          <div className="flex flex-wrap gap-2">
            {sessions.map((session) => {
              const isSelected = session.id === activeSessionId;
              return (
                <button
                  key={session.id}
                  type="button"
                  aria-pressed={isSelected}
                  onClick={() => setActiveSessionId(session.id)}
                  className={`rounded-xl border px-3 py-2 text-left text-xs transition ${
                    isSelected
                      ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-200"
                      : "border-slate-700 bg-slate-950/60 text-slate-300 hover:border-slate-600 hover:bg-slate-800/80"
                  }`}
                >
                  <span className="font-medium">{session.title}</span>
                  <span className="ml-2 font-mono text-[11px] text-slate-400">
                    {session.repoName}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {activeSession && (
        <div className="flex flex-col gap-4 border-t border-slate-800 pt-4">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-medium text-slate-100">{activeSession.title}</h3>
            <span className="rounded-full border border-slate-700 bg-slate-950 px-2.5 py-0.5 font-mono text-xs text-slate-300">
              {activeSession.repoName}
            </span>
          </div>

          <div className="flex max-h-96 flex-col gap-3 overflow-y-auto rounded-xl border border-slate-800 bg-slate-950/60 p-4">
            {messages.length === 0 && !streamingText ? (
              <p className="text-sm text-slate-500">Send a prompt to start this session.</p>
            ) : (
              messages.map((msg) => (
                <article
                  key={msg.id}
                  className={`rounded-xl border px-3.5 py-2.5 text-sm ${
                    msg.role === "user"
                      ? "border-slate-700 bg-slate-900 text-slate-100"
                      : "border-emerald-500/20 bg-emerald-950/20 text-slate-100"
                  }`}
                >
                  <div className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                    {msg.role === "user" ? "You" : "Assistant"}
                  </div>
                  <p className="whitespace-pre-wrap break-words">{msg.content}</p>
                </article>
              ))
            )}

            {streamingText && (
              <article
                aria-live="polite"
                className="rounded-xl border border-emerald-500/30 bg-emerald-950/30 px-3.5 py-2.5 text-sm text-slate-100"
              >
                <div className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-emerald-300">
                  Assistant (Streaming)
                </div>
                <p className="whitespace-pre-wrap break-words">{streamingText}</p>
              </article>
            )}
          </div>

          {turnError && (
            <div
              role="alert"
              className="rounded-xl border border-rose-500/40 bg-rose-950/30 px-4 py-3 text-sm text-rose-200"
            >
              <strong className="font-semibold">Turn Error:</strong> {turnError}
            </div>
          )}

          <form onSubmit={(e) => void handleSubmitPrompt(e)} className="flex flex-col gap-3">
            <label htmlFor="prompt-input" className="text-xs font-medium text-slate-300">
              Prompt
            </label>
            <textarea
              id="prompt-input"
              rows={3}
              value={promptInput}
              onChange={(e) => setPromptInput(e.target.value)}
              placeholder={`Ask about ${activeSession.repoName}…`}
              disabled={isSending}
              className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-emerald-500 focus:outline-none disabled:opacity-60"
            />
            <div className="flex justify-end">
              <button
                type="submit"
                disabled={isSending || promptInput.trim().length === 0}
                className="rounded-xl bg-emerald-500 px-4 py-2 text-sm font-medium text-slate-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {isSending ? "Running…" : "Send"}
              </button>
            </div>
          </form>
        </div>
      )}
    </section>
  );
}
