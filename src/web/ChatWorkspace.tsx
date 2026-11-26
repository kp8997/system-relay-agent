import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import {
  AGY_MODEL_PRESETS,
  DEFAULT_PROVIDER_ID,
  type AcpConfigOption,
  type AnswerQuestionRequest,
  type ApprovalDecision,
  type ApprovalRecord,
  type AttachedResource,
  type ChatMessage,
  type ContextUsageSnapshot,
  type ProviderCapabilitiesResponse,
  type ProviderSummary,
  type QuestionRecord,
  type ReasoningEffort,
  type RepoSummary,
  type SessionEvent,
  type SessionMode,
  type SessionRecord,
  type SessionUsageContext,
  type SkillSummary,
  type TurnUsageRecord
} from "../shared/chat.js";
import {
  answerSessionQuestion,
  cancelSessionTurn,
  createSession,
  fetchProviderCapabilities,
  fetchProviders,
  fetchRepos,
  fetchSessionDetail,
  fetchSessions,
  fetchSkills,
  resolveSessionApproval,
  sendSessionMessage,
  subscribeToSessionEvents,
  updateSession
} from "./chatClient.js";
import { getCursorStore } from "./cursorStore.js";
import {
  PermissionCard,
  QuestionCard,
  ThoughtBlock,
  ToolCallPills,
  type ToolCallItem
} from "./InteractiveCards.js";
import { DiffViewer } from "./DiffViewer.js";
import { DocumentLibrary } from "./DocumentLibrary.js";
import { ProviderInspector } from "./ProviderInspector.js";
import { isSameResource, ResourceChips, ResourcePicker } from "./ResourcePicker.js";

const INITIAL_SSE_RECONNECT_DELAY_MS = 250;
const MAX_SSE_RECONNECT_DELAY_MS = 10_000;
const APPROVE_PLAN_PROMPT = "Approved. Please proceed with executing the plan.";
const REASONING_EFFORT_OPTIONS: readonly ReasoningEffort[] = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max"
];

function formatCompactTokens(value: number): string {
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(1)}M`;
  }
  if (value >= 1_000) {
    return `${(value / 1_000).toFixed(1)}k`;
  }
  return String(value);
}

function computeContextUsage(snapshot: ContextUsageSnapshot): SessionUsageContext {
  const percent =
    snapshot.size > 0
      ? Math.min(100, Math.round((snapshot.used / snapshot.size) * 1000) / 10)
      : 0;
  return {
    ...snapshot,
    percent
  };
}

function upsertTurnUsage(
  existing: TurnUsageRecord[],
  incoming: TurnUsageRecord
): TurnUsageRecord[] {
  if (existing.some((item) => item.id === incoming.id)) {
    return existing;
  }
  return [...existing, incoming];
}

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

function upsertToolCall(existing: ToolCallItem[], incoming: ToolCallItem): ToolCallItem[] {
  const idx = existing.findIndex((item) => item.callId === incoming.callId);
  if (idx === -1) {
    return [...existing, incoming];
  }
  const updated = [...existing];
  updated[idx] = {
    ...updated[idx]!,
    ...incoming,
    detail: incoming.detail ?? updated[idx]!.detail
  };
  return updated;
}

function upsertPendingApproval(
  existing: ApprovalRecord[],
  incoming: ApprovalRecord
): ApprovalRecord[] {
  if (incoming.status !== "pending") {
    return existing.filter((item) => item.id !== incoming.id);
  }
  if (existing.some((item) => item.id === incoming.id)) {
    return existing;
  }
  return [...existing, incoming];
}

function upsertPendingQuestion(
  existing: QuestionRecord[],
  incoming: QuestionRecord
): QuestionRecord[] {
  if (incoming.status !== "pending") {
    return existing.filter((item) => item.id !== incoming.id);
  }
  if (existing.some((item) => item.id === incoming.id)) {
    return existing;
  }
  return [...existing, incoming];
}

function waitWithAbortAndWake(
  ms: number,
  signal: AbortSignal,
  registerWake: (wake: (() => void) | null) => void
): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      registerWake(null);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    registerWake(finish);
    signal.addEventListener("abort", finish, { once: true });
  });
}

export function ChatWorkspace() {
  const [repos, setRepos] = useState<RepoSummary[]>([]);
  const [providers, setProviders] = useState<ProviderSummary[]>([]);
  const [selectedProviderId, setSelectedProviderId] = useState<string>(DEFAULT_PROVIDER_ID);
  const [capabilitiesByProvider, setCapabilitiesByProvider] = useState<
    Record<string, ProviderCapabilitiesResponse>
  >({});
  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const [selectedRepo, setSelectedRepo] = useState<string>("");
  const [draftMode, setDraftMode] = useState<SessionMode>("execute");
  const [draftModel, setDraftModel] = useState<string>("");
  const [draftEffort, setDraftEffort] = useState<ReasoningEffort | "">("");
  const [draftAttachments, setDraftAttachments] = useState<AttachedResource[]>([]);
  const [showDraftPicker, setShowDraftPicker] = useState<boolean>(false);
  const [slashMenuOpen, setSlashMenuOpen] = useState<boolean>(false);

  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [sessionTitleInput, setSessionTitleInput] = useState<string>("");
  const [showActivePicker, setShowActivePicker] = useState<boolean>(false);
  const [gitInspectorOpen, setGitInspectorOpen] = useState<boolean>(false);
  const [documentLibraryOpen, setDocumentLibraryOpen] = useState<boolean>(false);
  const [providerInspectorOpen, setProviderInspectorOpen] = useState<boolean>(false);
  const [gitRefreshToken, setGitRefreshToken] = useState<number>(0);
  const [isUpdatingSession, setIsUpdatingSession] = useState<boolean>(false);

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [thoughtText, setThoughtText] = useState<string>("");
  const [toolCalls, setToolCalls] = useState<ToolCallItem[]>([]);
  const [streamingText, setStreamingText] = useState<string>("");
  const [pendingApprovals, setPendingApprovals] = useState<ApprovalRecord[]>([]);
  const [pendingQuestions, setPendingQuestions] = useState<QuestionRecord[]>([]);
  const [contextUsage, setContextUsage] = useState<SessionUsageContext | null>(null);
  const [turnUsages, setTurnUsages] = useState<TurnUsageRecord[]>([]);
  const [resolvingPromptIds, setResolvingPromptIds] = useState<Record<string, boolean>>({});

  const [promptInput, setPromptInput] = useState<string>("");
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const [turnError, setTurnError] = useState<string | null>(null);
  const [isCreatingSession, setIsCreatingSession] = useState<boolean>(false);
  const [isSending, setIsSending] = useState<boolean>(false);
  const [isCancelling, setIsCancelling] = useState<boolean>(false);

  const lastEventIdRef = useRef<number>(0);
  const activeSessionIdRef = useRef<string | null>(null);
  const promptTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  activeSessionIdRef.current = activeSessionId;

  const selectSession = useCallback((nextId: string | null) => {
    setActiveSessionId(nextId);
    setShowActivePicker(false);
    setSlashMenuOpen(false);
    void getCursorStore().setActiveSessionId(nextId);
  }, []);

  const loadWorkspaceLists = useCallback(async (signal?: AbortSignal) => {
    try {
      const cursorStore = getCursorStore();
      const [repoList, sessionList, skillList, providerList, savedActiveId] = await Promise.all([
        fetchRepos(signal),
        fetchSessions(signal),
        fetchSkills(signal).catch(() => []),
        fetchProviders(signal).catch(() => null),
        cursorStore.getActiveSessionId()
      ]);
      if (signal?.aborted) {
        return;
      }
      setRepos(repoList);
      setSessions(sessionList);
      setSkills(skillList);
      if (providerList) {
        setProviders(providerList.providers);
        setSelectedProviderId((current) => {
          if (current && providerList.providers.some((p) => p.id === current)) {
            return current;
          }
          return providerList.defaultProviderId || DEFAULT_PROVIDER_ID;
        });
      }
      setSelectedRepo((current) => {
        if (current && repoList.some((r) => r.name === current)) {
          return current;
        }
        return repoList[0]?.name ?? "";
      });
      if (
        savedActiveId &&
        activeSessionIdRef.current === null &&
        sessionList.some((s) => s.id === savedActiveId)
      ) {
        setActiveSessionId(savedActiveId);
      }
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
      setThoughtText("");
      setToolCalls([]);
      setStreamingText("");
      setPendingApprovals([]);
      setPendingQuestions([]);
      setContextUsage(null);
      setTurnUsages([]);
      setTurnError(null);
      setIsSending(false);
      setIsCancelling(false);
      lastEventIdRef.current = 0;
      return;
    }

    const sessionId = activeSessionId;
    const cursorStore = getCursorStore();
    const controller = new AbortController();
    const seenEventIds = new Set<number>();
    const resolvedApprovalIds = new Set<string>();
    const resolvedQuestionIds = new Set<string>();

    let detailLatestEventId = 0;
    let detailCompletedAssistantTurn = false;
    let highestAppliedLiveEventId = 0;
    let attemptController: AbortController | null = null;
    let wakeBackoff: (() => void) | null = null;
    let wakeRequested = false;

    lastEventIdRef.current = 0;
    setMessages([]);
    setThoughtText("");
    setToolCalls([]);
    setPendingApprovals([]);
    setPendingQuestions([]);
    setContextUsage(null);
    setTurnUsages([]);
    setResolvingPromptIds({});
    setTurnError(null);
    setStreamingText("");
    setIsSending(false);
    setIsCancelling(false);

    const recordCursor = (eventId: number) => {
      lastEventIdRef.current = Math.max(lastEventIdRef.current, eventId);
      void cursorStore.setLastEventId(sessionId, eventId);
    };

    const handleSessionEvent = (event: SessionEvent) => {
      if (seenEventIds.has(event.id)) {
        return;
      }
      seenEventIds.add(event.id);
      recordCursor(event.id);
      highestAppliedLiveEventId = Math.max(highestAppliedLiveEventId, event.id);
      const isHistoricalAlreadyLoaded =
        detailCompletedAssistantTurn && event.id <= detailLatestEventId;

      if (event.type === "user_message") {
        setMessages((prev) => upsertMessage(prev, event.payload.message));
        if (!isHistoricalAlreadyLoaded) {
          setStreamingText("");
          setThoughtText("");
          setToolCalls([]);
          setTurnError(null);
          setIsSending(true);
        }
      } else if (event.type === "thought_delta") {
        if (!isHistoricalAlreadyLoaded) {
          setThoughtText((prev) => prev + event.payload.delta);
        }
      } else if (event.type === "tool_call") {
        if (!isHistoricalAlreadyLoaded) {
          setToolCalls((prev) => upsertToolCall(prev, event.payload));
        }
      } else if (event.type === "assistant_delta") {
        if (!isHistoricalAlreadyLoaded) {
          setStreamingText((prev) => prev + event.payload.delta);
        }
      } else if (event.type === "approval_required") {
        const approval = event.payload.approval;
        if (!isHistoricalAlreadyLoaded && !resolvedApprovalIds.has(approval.id)) {
          setPendingApprovals((prev) => upsertPendingApproval(prev, approval));
        }
      } else if (event.type === "approval_resolved") {
        const approval = event.payload.approval;
        resolvedApprovalIds.add(approval.id);
        setPendingApprovals((prev) => prev.filter((item) => item.id !== approval.id));
      } else if (event.type === "question_required") {
        const question = event.payload.question;
        if (!isHistoricalAlreadyLoaded && !resolvedQuestionIds.has(question.id)) {
          setPendingQuestions((prev) => upsertPendingQuestion(prev, question));
        }
      } else if (event.type === "question_answered") {
        const question = event.payload.question;
        resolvedQuestionIds.add(question.id);
        setPendingQuestions((prev) => prev.filter((item) => item.id !== question.id));
      } else if (event.type === "config_option_update") {
        const { configOptions, configValues } = event.payload;
        setSessions((prev) =>
          prev.map((item) => {
            if (item.id !== sessionId) {
              return item;
            }
            const nextAcpConfig = { ...item.acpConfig, ...configValues };
            const effortVal = configValues.thought_level;
            return {
              ...item,
              acpConfig: nextAcpConfig,
              ...(configValues.model ? { model: configValues.model } : {}),
              ...(effortVal && REASONING_EFFORT_OPTIONS.includes(effortVal as ReasoningEffort)
                ? { effort: effortVal as ReasoningEffort }
                : {})
            };
          })
        );
        if (configOptions.length > 0) {
          setCapabilitiesByProvider((prev) => {
            const targetProviderId =
              sessionsRef.current.find((s) => s.id === sessionId)?.providerId ?? DEFAULT_PROVIDER_ID;
            const currentCaps = prev[targetProviderId];
            if (!currentCaps) {
              return prev;
            }
            return {
              ...prev,
              [targetProviderId]: { ...currentCaps, configOptions }
            };
          });
        }
      } else if (event.type === "available_commands_update") {
        const commands = event.payload.availableCommands;
        setCapabilitiesByProvider((prev) => {
          const targetProviderId =
            sessionsRef.current.find((s) => s.id === sessionId)?.providerId ?? DEFAULT_PROVIDER_ID;
          const currentCaps = prev[targetProviderId];
          if (!currentCaps) {
            return prev;
          }
          return {
            ...prev,
            [targetProviderId]: { ...currentCaps, availableCommands: commands }
          };
        });
      } else if (event.type === "session_info_update") {
        const nextTitle = event.payload.title;
        if (nextTitle) {
          setSessions((prev) =>
            prev.map((item) => (item.id === sessionId ? { ...item, title: nextTitle } : item))
          );
        }
      } else if (event.type === "usage_update") {
        if (!isHistoricalAlreadyLoaded) {
          setContextUsage(computeContextUsage(event.payload));
        }
      } else if (event.type === "turn_done") {
        setStreamingText("");
        setTurnError(null);
        setPendingApprovals([]);
        setPendingQuestions([]);
        setMessages((prev) => upsertMessage(prev, event.payload.message));
        const turnUsage = event.payload.usage;
        if (turnUsage) {
          setTurnUsages((prev) => upsertTurnUsage(prev, turnUsage));
          if (
            turnUsage.contextUsed !== null &&
            turnUsage.contextSize !== null &&
            turnUsage.contextSize > 0
          ) {
            setContextUsage(
              computeContextUsage({
                used: turnUsage.contextUsed,
                size: turnUsage.contextSize
              })
            );
          }
        }
        setGitRefreshToken((prev) => prev + 1);
        setIsSending(false);
        setIsCancelling(false);
      } else if (event.type === "turn_error") {
        setStreamingText("");
        setPendingApprovals([]);
        setPendingQuestions([]);
        if (!isHistoricalAlreadyLoaded) {
          setTurnError(event.payload.error);
        }
        setIsSending(false);
        setIsCancelling(false);
      } else if (event.type === "turn_cancelled") {
        setStreamingText("");
        setPendingApprovals([]);
        setPendingQuestions([]);
        setIsSending(false);
        setIsCancelling(false);
      }
    };

    void (async () => {
      try {
        const detail = await fetchSessionDetail(sessionId, controller.signal);
        if (controller.signal.aborted) {
          return;
        }
        detailLatestEventId = detail.latestEventId ?? 0;
        detailCompletedAssistantTurn =
          !detail.activeTurn && detail.messages.at(-1)?.role === "assistant";
        recordCursor(detailLatestEventId);

        setSessions((prev) => {
          const exists = prev.some((item) => item.id === detail.session.id);
          if (!exists) {
            return [detail.session, ...prev];
          }
          return prev.map((item) => (item.id === detail.session.id ? detail.session : item));
        });
        setMessages((prev) => mergeMessages(prev, detail.messages));
        if (detail.latestUsage !== undefined) {
          setContextUsage(detail.latestUsage);
        }
        if (detail.recentUsage) {
          setTurnUsages(detail.recentUsage);
        }
        setPendingApprovals((prev) => {
          let merged = [...prev];
          for (const approval of detail.pendingApprovals) {
            if (!resolvedApprovalIds.has(approval.id)) {
              merged = upsertPendingApproval(merged, approval);
            }
          }
          return merged;
        });
        setPendingQuestions((prev) => {
          let merged = [...prev];
          for (const question of detail.pendingQuestions) {
            if (!resolvedQuestionIds.has(question.id)) {
              merged = upsertPendingQuestion(merged, question);
            }
          }
          return merged;
        });

        if (highestAppliedLiveEventId <= detailLatestEventId) {
          setIsSending(detail.activeTurn);
          if (!detail.activeTurn) {
            setStreamingText("");
          }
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

    let reconnectAttempt = 0;

    const triggerImmediateReconnect = () => {
      if (controller.signal.aborted) {
        return;
      }
      reconnectAttempt = 0;
      wakeRequested = true;
      if (wakeBackoff) {
        const wake = wakeBackoff;
        wakeBackoff = null;
        wake();
      } else if (attemptController) {
        attemptController.abort();
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        triggerImmediateReconnect();
      }
    };
    const onOnline = () => {
      triggerImmediateReconnect();
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("online", onOnline);

    void (async () => {
      const persistedCursor = await cursorStore.getLastEventId(sessionId);
      if (controller.signal.aborted) {
        return;
      }
      lastEventIdRef.current = Math.max(lastEventIdRef.current, persistedCursor);

      let hadStreamConnectionError = false;

      while (!controller.signal.aborted) {
        wakeRequested = false;
        const perAttemptController = new AbortController();
        attemptController = perAttemptController;
        const onOuterAbort = () => {
          perAttemptController.abort();
        };
        controller.signal.addEventListener("abort", onOuterAbort, { once: true });

        let streamError: Error | null = null;
        await subscribeToSessionEvents({
          sessionId,
          afterEventId: lastEventIdRef.current,
          signal: perAttemptController.signal,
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

        controller.signal.removeEventListener("abort", onOuterAbort);
        if (attemptController === perAttemptController) {
          attemptController = null;
        }

        if (controller.signal.aborted) {
          break;
        }

        if (streamError && !perAttemptController.signal.aborted) {
          hadStreamConnectionError = true;
          setTurnError((current) => current ?? streamError!.message);
        }

        if (wakeRequested) {
          continue;
        }

        const delayMs = Math.min(
          INITIAL_SSE_RECONNECT_DELAY_MS * 2 ** reconnectAttempt,
          MAX_SSE_RECONNECT_DELAY_MS
        );
        reconnectAttempt = Math.min(reconnectAttempt + 1, 10);
        await waitWithAbortAndWake(delayMs, controller.signal, (wake) => {
          wakeBackoff = wake;
        });
      }
    })();

    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("online", onOnline);
      controller.abort();
    };
  }, [activeSessionId]);

  const effectiveDraftMode: SessionMode = selectedRepo === "" ? "plan" : draftMode;
  const canCreateSession =
    (selectedRepo !== "" || draftAttachments.length > 0) && !isCreatingSession;

  const handleAttachDraft = (resource: AttachedResource) => {
    setDraftAttachments((prev) =>
      prev.some((item) => isSameResource(item, resource)) ? prev : [...prev, resource]
    );
  };

  const handleRemoveDraft = (resource: AttachedResource) => {
    setDraftAttachments((prev) => prev.filter((item) => !isSameResource(item, resource)));
  };

  const handleCreateSession = async () => {
    if (!canCreateSession) {
      return;
    }
    setWorkspaceError(null);
    setIsCreatingSession(true);
    try {
      const created = await createSession({
        repoName: selectedRepo || null,
        providerId: selectedProviderId,
        mode: effectiveDraftMode,
        model: draftModel || null,
        effort: draftEffort || null,
        attachedResources: draftAttachments,
        title: sessionTitleInput.trim() || undefined
      });
      setSessionTitleInput("");
      setDraftModel("");
      setDraftEffort("");
      setDraftAttachments([]);
      setShowDraftPicker(false);
      setSessions((prev) => [created, ...prev.filter((s) => s.id !== created.id)]);
      selectSession(created.id);
    } catch (error) {
      setWorkspaceError(error instanceof Error ? error.message : "Failed to create session");
    } finally {
      setIsCreatingSession(false);
    }
  };

  const sendPromptText = async (rawContent: string, clearComposer = false) => {
    const content = rawContent.trim();
    if (!activeSessionId || !content || isSending) {
      return;
    }

    const targetSessionId = activeSessionId;
    setTurnError(null);
    setStreamingText("");
    setThoughtText("");
    setToolCalls([]);
    setIsSending(true);
    if (clearComposer) {
      setPromptInput("");
    }

    try {
      const result = await sendSessionMessage(targetSessionId, content);
      if (activeSessionIdRef.current !== targetSessionId) {
        return;
      }
      setMessages((prev) => upsertMessage(prev, result.userMessage));
    } catch (error) {
      if (activeSessionIdRef.current !== targetSessionId) {
        return;
      }
      const message = error instanceof Error ? error.message : "Failed to run turn";
      setTurnError((current) => current ?? message);
      setIsSending(false);
    }
  };

  const handleSubmitPrompt = async (event: FormEvent) => {
    event.preventDefault();
    await sendPromptText(promptInput, true);
  };

  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;
  const sessionsRef = useRef<SessionRecord[]>(sessions);
  sessionsRef.current = sessions;

  const activeProviderId = activeSession?.providerId ?? selectedProviderId;

  useEffect(() => {
    const idsToFetch = Array.from(new Set([selectedProviderId, activeProviderId].filter(Boolean)));
    const missing = idsToFetch.filter((id) => !capabilitiesByProvider[id]);
    if (missing.length === 0) {
      return;
    }
    const controller = new AbortController();
    for (const id of missing) {
      void fetchProviderCapabilities(id, { signal: controller.signal })
        .then((caps) => {
          if (controller.signal.aborted) {
            return;
          }
          setCapabilitiesByProvider((prev) => ({
            ...prev,
            [id]: caps
          }));
        })
        .catch(() => {
          // Fallback gracefully to static presets when runtime probe is unavailable.
        });
    }
    return () => {
      controller.abort();
    };
  }, [selectedProviderId, activeProviderId, capabilitiesByProvider]);

  const draftCapabilities = capabilitiesByProvider[selectedProviderId] ?? null;
  const draftConfigOptions: AcpConfigOption[] = draftCapabilities?.configOptions ?? [];
  const draftModelOpt = draftConfigOptions.find(
    (opt) => opt.category === "model" || opt.id === "model"
  );
  const draftEffortOpt = draftConfigOptions.find(
    (opt) =>
      opt.category === "thought_level" ||
      opt.id === "thought_level" ||
      opt.id === "reasoning_effort" ||
      opt.id === "effort"
  );
  const draftModelChoices =
    draftModelOpt && draftModelOpt.options.length > 0
      ? draftModelOpt.options
      : AGY_MODEL_PRESETS.map((preset) => ({ value: preset, name: preset }));
  const draftEffortChoices =
    draftEffortOpt && draftEffortOpt.options.length > 0
      ? draftEffortOpt.options
      : REASONING_EFFORT_OPTIONS.map((level) => ({ value: level, name: level }));

  const activeCapabilities = capabilitiesByProvider[activeProviderId] ?? null;
  const configOptions: AcpConfigOption[] = activeCapabilities?.configOptions ?? [];
  const modelConfigOption = configOptions.find(
    (opt) => opt.category === "model" || opt.id === "model"
  );
  const effortConfigOption = configOptions.find(
    (opt) =>
      opt.category === "thought_level" ||
      opt.id === "thought_level" ||
      opt.id === "reasoning_effort" ||
      opt.id === "effort"
  );
  const extraConfigOptions = configOptions.filter(
    (opt) =>
      opt.type === "select" &&
      opt.id !== modelConfigOption?.id &&
      opt.id !== effortConfigOption?.id &&
      opt.category !== "mode" &&
      opt.id !== "mode"
  );
  const modelChoices =
    modelConfigOption && modelConfigOption.options.length > 0
      ? modelConfigOption.options
      : AGY_MODEL_PRESETS.map((preset) => ({ value: preset, name: preset }));
  const effortChoices =
    effortConfigOption && effortConfigOption.options.length > 0
      ? effortConfigOption.options
      : REASONING_EFFORT_OPTIONS.map((level) => ({ value: level, name: level }));

  const availableCommands = activeCapabilities?.availableCommands ?? [];
  const slashPrefixMatch = /^\/([^\s]*)$/.exec(promptInput);
  const slashQuery = slashPrefixMatch ? slashPrefixMatch[1]!.toLowerCase() : "";
  const isSlashMenuVisible =
    availableCommands.length > 0 && (slashMenuOpen || slashPrefixMatch !== null);
  const filteredCommands = slashQuery
    ? availableCommands.filter(
        (cmd) =>
          cmd.name.toLowerCase().includes(slashQuery) ||
          (cmd.description?.toLowerCase().includes(slashQuery) ?? false)
      )
    : availableCommands;

  const handleUpdateActiveSession = async (patch: {
    repoName?: string | null;
    mode?: SessionMode;
    attachedResources?: AttachedResource[];
    model?: string | null;
    effort?: ReasoningEffort | null;
    acpConfig?: Record<string, string>;
  }): Promise<SessionRecord | null> => {
    if (!activeSession || isSending || isUpdatingSession) {
      return null;
    }
    setWorkspaceError(null);
    setIsUpdatingSession(true);
    try {
      const updated = await updateSession(activeSession.id, patch);
      setSessions((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
      return updated;
    } catch (error) {
      setWorkspaceError(error instanceof Error ? error.message : "Failed to update session");
      return null;
    } finally {
      setIsUpdatingSession(false);
    }
  };

  const handleAttachActive = (resource: AttachedResource) => {
    if (!activeSession) {
      return;
    }
    if (activeSession.attachedResources.some((item) => isSameResource(item, resource))) {
      return;
    }
    void handleUpdateActiveSession({
      attachedResources: [...activeSession.attachedResources, resource]
    });
  };

  const handleRemoveActiveAttachment = (resource: AttachedResource) => {
    if (!activeSession) {
      return;
    }
    void handleUpdateActiveSession({
      attachedResources: activeSession.attachedResources.filter(
        (item) => !isSameResource(item, resource)
      )
    });
  };

  const handleApprovePlanAndExecute = async () => {
    if (!activeSession || activeSession.repoName === null || isSending || isUpdatingSession) {
      return;
    }
    const updated = await handleUpdateActiveSession({ mode: "execute" });
    if (!updated) {
      return;
    }
    setTurnError(null);
    setStreamingText("");
    setThoughtText("");
    setToolCalls([]);
    setIsSending(true);
    try {
      const result = await sendSessionMessage(updated.id, APPROVE_PLAN_PROMPT);
      if (activeSessionIdRef.current === updated.id) {
        setMessages((prev) => upsertMessage(prev, result.userMessage));
      }
    } catch (error) {
      setTurnError(error instanceof Error ? error.message : "Failed to start execution turn");
      setIsSending(false);
    }
  };

  const handleCancelTurn = async () => {
    if (!activeSession || !isSending || isCancelling) {
      return;
    }
    setIsCancelling(true);
    try {
      await cancelSessionTurn(activeSession.id);
    } catch (error) {
      setTurnError(error instanceof Error ? error.message : "Failed to cancel turn");
      setIsCancelling(false);
    }
  };

  const handleResolveApproval = async (approvalId: string, decision: ApprovalDecision) => {
    if (!activeSession) {
      return;
    }
    setResolvingPromptIds((prev) => ({ ...prev, [approvalId]: true }));
    try {
      const updated = await resolveSessionApproval(activeSession.id, approvalId, decision);
      setPendingApprovals((prev) => prev.filter((item) => item.id !== updated.id));
    } catch (error) {
      setTurnError(error instanceof Error ? error.message : "Failed to submit approval");
    } finally {
      setResolvingPromptIds((prev) => ({ ...prev, [approvalId]: false }));
    }
  };

  const handleAnswerQuestion = async (questionId: string, answer: AnswerQuestionRequest) => {
    if (!activeSession) {
      return;
    }
    setResolvingPromptIds((prev) => ({ ...prev, [questionId]: true }));
    try {
      const updated = await answerSessionQuestion(activeSession.id, questionId, answer);
      setPendingQuestions((prev) => prev.filter((item) => item.id !== updated.id));
    } catch (error) {
      setTurnError(error instanceof Error ? error.message : "Failed to submit answer");
    } finally {
      setResolvingPromptIds((prev) => ({ ...prev, [questionId]: false }));
    }
  };

  const showApprovePlanCta = Boolean(
    activeSession &&
      activeSession.repoName !== null &&
      activeSession.mode === "plan" &&
      !isSending &&
      !isUpdatingSession &&
      messages.at(-1)?.role === "assistant" &&
      pendingApprovals.length === 0 &&
      pendingQuestions.length === 0
  );

  const contextThreshold =
    contextUsage === null
      ? "normal"
      : contextUsage.percent >= 90
        ? "critical"
        : contextUsage.percent >= 75
          ? "warning"
          : "normal";
  const supportsCompactCommand = availableCommands.some((cmd) => cmd.name === "compact");

  return (
    <section className="flex flex-col gap-5 rounded-2xl border border-slate-800 bg-slate-900/60 p-5">
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-end gap-3">
          <div className="flex min-w-44 flex-1 flex-col gap-1.5">
            <label htmlFor="repo-select" className="text-xs font-medium text-slate-300">
              Target Repository
            </label>
            <select
              id="repo-select"
              value={selectedRepo}
              onChange={(e) => {
                const next = e.target.value;
                setSelectedRepo(next);
                if (next === "") {
                  setDraftMode("plan");
                }
              }}
              className="min-h-11 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 focus:border-emerald-500 focus:outline-none"
            >
              <option value="">None (Read-Only Context/Docs)</option>
              {repos.map((repo) => (
                <option key={repo.name} value={repo.name}>
                  {repo.name}
                </option>
              ))}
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
              className="min-h-11 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-emerald-500 focus:outline-none"
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-slate-300">Mode</span>
            <div className="inline-flex rounded-xl border border-slate-700 bg-slate-950 p-1" role="group" aria-label="New session mode">
              <button
                type="button"
                aria-pressed={effectiveDraftMode === "plan"}
                onClick={() => setDraftMode("plan")}
                className={`min-h-9 rounded-lg px-3 py-1 text-xs font-medium transition ${
                  effectiveDraftMode === "plan"
                    ? "bg-sky-500/25 text-sky-200"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                Plan
              </button>
              <button
                type="button"
                aria-pressed={effectiveDraftMode === "execute"}
                disabled={selectedRepo === ""}
                onClick={() => setDraftMode("execute")}
                className={`min-h-9 rounded-lg px-3 py-1 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-40 ${
                  effectiveDraftMode === "execute"
                    ? "bg-emerald-500/25 text-emerald-200"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                Execute
              </button>
            </div>
          </div>

          {providers.length > 1 && (
            <div className="flex flex-col gap-1.5">
              <label htmlFor="provider-select" className="text-xs font-medium text-slate-300">
                Provider
              </label>
              <select
                id="provider-select"
                value={selectedProviderId}
                onChange={(e) => setSelectedProviderId(e.target.value)}
                className="min-h-11 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 focus:border-emerald-500 focus:outline-none"
              >
                {providers.map((provider) => (
                  <option key={provider.id} value={provider.id}>
                    {provider.displayName}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div className="flex flex-col gap-1.5">
            <label htmlFor="new-model-select" className="text-xs font-medium text-slate-300">
              Model
            </label>
            <select
              id="new-model-select"
              value={draftModel}
              onChange={(e) => setDraftModel(e.target.value)}
              className="min-h-11 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 focus:border-emerald-500 focus:outline-none"
            >
              <option value="">Default Model</option>
              {draftModelChoices.map((choice) => (
                <option key={choice.value} value={choice.value}>
                  {choice.name}
                </option>
              ))}
            </select>
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="new-effort-select" className="text-xs font-medium text-slate-300">
              Effort
            </label>
            <select
              id="new-effort-select"
              value={draftEffort}
              onChange={(e) => setDraftEffort(e.target.value as ReasoningEffort | "")}
              className="min-h-11 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 focus:border-emerald-500 focus:outline-none"
            >
              <option value="">Default Effort</option>
              {draftEffortChoices.map((choice) => (
                <option key={choice.value} value={choice.value}>
                  {choice.name}
                </option>
              ))}
            </select>
          </div>

          <button
            type="button"
            onClick={() => setShowDraftPicker((prev) => !prev)}
            className="min-h-11 rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2 text-xs font-medium text-slate-200 transition hover:border-slate-500"
          >
            + Attach Folder / File
          </button>

          <button
            type="button"
            onClick={() => setDocumentLibraryOpen(true)}
            className="min-h-11 rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2 text-xs font-medium text-slate-200 transition hover:border-slate-500"
          >
            Documents
          </button>

          <button
            type="button"
            onClick={() => setProviderInspectorOpen(true)}
            className="min-h-11 rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2 text-xs font-medium text-slate-200 transition hover:border-slate-500"
          >
            Provider
          </button>

          <button
            type="button"
            onClick={() => void handleCreateSession()}
            disabled={!canCreateSession}
            className="min-h-11 rounded-xl bg-emerald-500 px-4 py-2 text-sm font-medium text-slate-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isCreatingSession ? "Creating…" : "New Session"}
          </button>
        </div>

        <ResourceChips resources={draftAttachments} onRemove={handleRemoveDraft} />

        {skills.length > 0 && (
          <div
            aria-label="Mounted read-only skills"
            className="flex flex-wrap items-center gap-1.5 text-xs text-slate-400"
          >
            <span className="font-semibold text-slate-300">
              Skills ({skills.length}):
            </span>
            {skills.map((skill) => (
              <span
                key={skill.name}
                title={skill.description}
                className="rounded-full border border-slate-700 bg-slate-950/70 px-2 py-0.5 font-mono text-[11px] text-slate-300"
              >
                {skill.name}
              </span>
            ))}
          </div>
        )}

        {showDraftPicker && (
          <ResourcePicker
            attachedResources={draftAttachments}
            onAttach={handleAttachDraft}
            onClose={() => setShowDraftPicker(false)}
          />
        )}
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
            No sessions yet. Select a repository or attach a workspace folder and create a session.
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
                  onClick={() => selectSession(session.id)}
                  className={`min-h-10 rounded-xl border px-3 py-2 text-left text-xs transition ${
                    isSelected
                      ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-200"
                      : "border-slate-700 bg-slate-950/60 text-slate-300 hover:border-slate-600 hover:bg-slate-800/80"
                  }`}
                >
                  <span className="font-medium">{session.title}</span>
                  <span className="ml-2 font-mono text-[11px] text-slate-400">
                    {session.repoName ?? "read-only"} · {session.mode}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {activeSession && (
        <div className="flex flex-col gap-4 border-t border-slate-800 pt-4">
          <div className="flex flex-col gap-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-sm font-medium text-slate-100">{activeSession.title}</h3>
                <select
                  aria-label="Switch target repo"
                  value={activeSession.repoName ?? ""}
                  disabled={isSending || isUpdatingSession}
                  onChange={(e) => {
                    const nextRepo = e.target.value || null;
                    if (nextRepo !== activeSession.repoName) {
                      void handleUpdateActiveSession({ repoName: nextRepo });
                    }
                  }}
                  className="min-h-9 rounded-full border border-slate-700 bg-slate-950 px-2.5 py-1 font-mono text-xs text-slate-200 focus:border-emerald-500 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <option value="" disabled={activeSession.attachedResources.length === 0}>
                    read-only
                  </option>
                  {repos.map((repo) => (
                    <option key={repo.name} value={repo.name}>
                      {repo.name}
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <select
                  aria-label="Session model"
                  value={activeSession.model ?? ""}
                  disabled={isSending || isUpdatingSession}
                  onChange={(e) => {
                    const nextModel = e.target.value || null;
                    if (nextModel !== activeSession.model) {
                      void handleUpdateActiveSession({ model: nextModel });
                    }
                  }}
                  className="min-h-9 rounded-xl border border-slate-700 bg-slate-950 px-2.5 py-1 text-xs text-slate-200 focus:border-emerald-500 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <option value="">Default Model</option>
                  {activeSession.model &&
                    !modelChoices.some((choice) => choice.value === activeSession.model) && (
                      <option value={activeSession.model}>{activeSession.model}</option>
                    )}
                  {modelChoices.map((choice) => (
                    <option key={choice.value} value={choice.value}>
                      {choice.name}
                    </option>
                  ))}
                </select>

                <select
                  aria-label="Reasoning effort"
                  value={activeSession.effort ?? ""}
                  disabled={isSending || isUpdatingSession}
                  onChange={(e) => {
                    const nextEffort = (e.target.value || null) as ReasoningEffort | null;
                    if (nextEffort !== activeSession.effort) {
                      void handleUpdateActiveSession({ effort: nextEffort });
                    }
                  }}
                  className="min-h-9 rounded-xl border border-slate-700 bg-slate-950 px-2.5 py-1 text-xs text-slate-200 focus:border-emerald-500 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <option value="">Default Effort</option>
                  {activeSession.effort &&
                    !effortChoices.some((choice) => choice.value === activeSession.effort) && (
                      <option value={activeSession.effort}>{activeSession.effort}</option>
                    )}
                  {effortChoices.map((choice) => (
                    <option key={choice.value} value={choice.value}>
                      {choice.name}
                    </option>
                  ))}
                </select>

                {extraConfigOptions.map((opt) => (
                  <select
                    key={opt.id}
                    aria-label={opt.name}
                    value={activeSession.acpConfig[opt.id] ?? opt.currentValue}
                    disabled={isSending || isUpdatingSession}
                    onChange={(e) => {
                      const nextValue = e.target.value;
                      void handleUpdateActiveSession({
                        acpConfig: {
                          ...activeSession.acpConfig,
                          [opt.id]: nextValue
                        }
                      });
                    }}
                    className="min-h-9 rounded-xl border border-slate-700 bg-slate-950 px-2.5 py-1 text-xs text-slate-200 focus:border-emerald-500 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {opt.options.map((choice) => (
                      <option key={choice.value} value={choice.value}>
                        {choice.name}
                      </option>
                    ))}
                  </select>
                ))}
                <div
                  className="inline-flex rounded-xl border border-slate-700 bg-slate-950 p-1"
                  role="group"
                  aria-label="Session mode"
                >
                  <button
                    type="button"
                    aria-pressed={activeSession.mode === "plan"}
                    disabled={isSending || isUpdatingSession}
                    onClick={() => {
                      if (activeSession.mode !== "plan") {
                        void handleUpdateActiveSession({ mode: "plan" });
                      }
                    }}
                    className={`min-h-9 rounded-lg px-2.5 py-1 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-50 ${
                      activeSession.mode === "plan"
                        ? "bg-sky-500/25 text-sky-200"
                        : "text-slate-400 hover:text-slate-200"
                    }`}
                  >
                    Plan
                  </button>
                  <button
                    type="button"
                    aria-pressed={activeSession.mode === "execute"}
                    disabled={isSending || isUpdatingSession || activeSession.repoName === null}
                    onClick={() => {
                      if (activeSession.mode !== "execute") {
                        void handleUpdateActiveSession({ mode: "execute" });
                      }
                    }}
                    className={`min-h-9 rounded-lg px-2.5 py-1 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-40 ${
                      activeSession.mode === "execute"
                        ? "bg-emerald-500/25 text-emerald-200"
                        : "text-slate-400 hover:text-slate-200"
                    }`}
                  >
                    Execute
                  </button>
                </div>

                <button
                  type="button"
                  disabled={isSending || isUpdatingSession}
                  onClick={() => setShowActivePicker((prev) => !prev)}
                  className="min-h-10 rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:border-slate-500 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  + Attach
                </button>
                {activeSession.repoName && (
                  <button
                    type="button"
                    onClick={() => setGitInspectorOpen(true)}
                    className="min-h-10 rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:border-slate-500"
                  >
                    Git Inspector
                  </button>
                )}

                {contextUsage && (
                  <div
                    aria-label="Context window usage"
                    data-threshold={contextThreshold}
                    className={`inline-flex min-h-9 items-center gap-2 rounded-full border px-2.5 py-1 font-mono text-[11px] ${
                      contextThreshold === "critical"
                        ? "border-rose-500/50 bg-rose-950/40 text-rose-200"
                        : contextThreshold === "warning"
                          ? "border-amber-500/50 bg-amber-950/40 text-amber-200"
                          : "border-slate-700 bg-slate-950 text-slate-300"
                    }`}
                  >
                    <span>
                      {formatCompactTokens(contextUsage.used)} / {formatCompactTokens(contextUsage.size)}{" "}
                      · {contextUsage.percent}%
                    </span>
                    {contextThreshold !== "normal" && supportsCompactCommand && (
                      <button
                        type="button"
                        aria-label="Compact context"
                        disabled={isSending}
                        onClick={() => void sendPromptText("/compact")}
                        className="rounded-md border border-current/40 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide transition hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        Compact
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>

            <ResourceChips
              resources={activeSession.attachedResources}
              disabled={
                isSending ||
                isUpdatingSession ||
                (activeSession.repoName === null && activeSession.attachedResources.length <= 1)
              }
              onRemove={handleRemoveActiveAttachment}
            />

            {showActivePicker && (
              <ResourcePicker
                attachedResources={activeSession.attachedResources}
                disabled={isSending || isUpdatingSession}
                onAttach={handleAttachActive}
                onClose={() => setShowActivePicker(false)}
              />
            )}
          </div>

          <div className="flex max-h-[30rem] flex-col gap-3 overflow-y-auto rounded-xl border border-slate-800 bg-slate-950/60 p-4">
            {messages.length === 0 && !thoughtText && toolCalls.length === 0 && !streamingText ? (
              <p className="text-sm text-slate-500">Send a prompt to start this session.</p>
            ) : (
              (() => {
                let assistantIndex = 0;
                return messages.map((msg) => {
                  const turnUsage =
                    msg.role === "assistant" ? (turnUsages[assistantIndex++] ?? null) : null;
                  return (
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
                      {turnUsage && (
                        <details className="mt-2 border-t border-emerald-500/20 pt-1.5 text-[11px] text-slate-400">
                          <summary className="cursor-pointer select-none font-mono text-slate-300">
                            {turnUsage.totalTokens.toLocaleString()} tok · {turnUsage.durationMs}ms
                            {turnUsage.stopReason ? ` · ${turnUsage.stopReason}` : ""}
                          </summary>
                          <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 font-mono text-[11px] text-slate-400">
                            <span>In: {turnUsage.inputTokens.toLocaleString()}</span>
                            <span>Cached: {turnUsage.cachedReadTokens.toLocaleString()}</span>
                            <span>Thought: {turnUsage.thoughtTokens.toLocaleString()}</span>
                            <span>Out: {turnUsage.outputTokens.toLocaleString()}</span>
                          </div>
                        </details>
                      )}
                    </article>
                  );
                });
              })()
            )}

            <ThoughtBlock thoughtText={thoughtText} isStreaming={isSending} />
            <ToolCallPills toolCalls={toolCalls} />

            {pendingApprovals.map((approval) => (
              <PermissionCard
                key={approval.id}
                approval={approval}
                busy={Boolean(resolvingPromptIds[approval.id])}
                onResolve={(id, decision) => void handleResolveApproval(id, decision)}
              />
            ))}

            {pendingQuestions.map((question) => (
              <QuestionCard
                key={question.id}
                question={question}
                busy={Boolean(resolvingPromptIds[question.id])}
                onSubmit={(id, answer) => void handleAnswerQuestion(id, answer)}
              />
            ))}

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

          {showApprovePlanCta && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-500/40 bg-emerald-950/20 px-4 py-3">
              <span className="text-xs text-emerald-200">
                Plan ready. Switch to Execute mode and carry out the plan?
              </span>
              <button
                type="button"
                onClick={() => void handleApprovePlanAndExecute()}
                className="min-h-11 rounded-xl bg-emerald-500 px-4 py-2 text-xs font-semibold text-slate-950 transition hover:bg-emerald-400"
              >
                Approve Plan & Execute
              </button>
            </div>
          )}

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
            {isSlashMenuVisible && filteredCommands.length > 0 && (
              <div
                role="listbox"
                aria-label="Slash commands menu"
                className="flex max-h-48 flex-col gap-1 overflow-y-auto rounded-xl border border-slate-700 bg-slate-950 p-1.5"
              >
                {filteredCommands.map((cmd) => (
                  <button
                    key={cmd.name}
                    type="button"
                    role="option"
                    aria-selected={false}
                    onClick={() => {
                      setPromptInput(`/${cmd.name} `);
                      setSlashMenuOpen(false);
                      promptTextareaRef.current?.focus();
                    }}
                    className="flex min-h-10 items-center justify-between gap-3 rounded-lg px-3 py-1.5 text-left text-xs text-slate-200 transition hover:bg-slate-800"
                  >
                    <span className="font-mono font-semibold text-emerald-300">/{cmd.name}</span>
                    {cmd.description && (
                      <span className="truncate text-slate-400">{cmd.description}</span>
                    )}
                  </button>
                ))}
              </div>
            )}
            <textarea
              ref={promptTextareaRef}
              id="prompt-input"
              rows={3}
              value={promptInput}
              onChange={(e) => setPromptInput(e.target.value)}
              placeholder={`Ask about ${activeSession.repoName ?? "this workspace"}…`}
              disabled={isSending}
              className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-emerald-500 focus:outline-none disabled:opacity-60"
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                {availableCommands.length > 0 && (
                  <button
                    type="button"
                    aria-label="Slash commands"
                    aria-expanded={isSlashMenuVisible}
                    onClick={() => setSlashMenuOpen((prev) => !prev)}
                    className="min-h-11 rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2 font-mono text-xs font-semibold text-slate-200 transition hover:border-slate-500"
                  >
                    /
                  </button>
                )}
              </div>
              <div className="flex flex-wrap justify-end gap-2">
                {isSending && (
                  <button
                    type="button"
                    disabled={isCancelling}
                    onClick={() => void handleCancelTurn()}
                    className="min-h-11 rounded-xl border border-rose-500/50 bg-rose-500/15 px-4 py-2 text-sm font-medium text-rose-200 transition hover:bg-rose-500/25 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {isCancelling ? "Cancelling…" : "Cancel"}
                  </button>
                )}
                <button
                  type="submit"
                  disabled={isSending || promptInput.trim().length === 0}
                  className="min-h-11 rounded-xl bg-emerald-500 px-4 py-2 text-sm font-medium text-slate-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {isSending ? "Running…" : "Send"}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}

      {activeSession?.repoName && (
        <DiffViewer
          repoName={activeSession.repoName}
          open={gitInspectorOpen}
          isTurnActive={isSending}
          refreshToken={gitRefreshToken}
          onClose={() => setGitInspectorOpen(false)}
        />
      )}

      <DocumentLibrary
        open={documentLibraryOpen}
        hasActiveSession={Boolean(activeSession)}
        onClose={() => setDocumentLibraryOpen(false)}
        onAttachToChat={(resource) => {
          if (activeSession) {
            if (isSending || isUpdatingSession) {
              return;
            }
            if (!activeSession.attachedResources.some((item) => isSameResource(item, resource))) {
              void handleUpdateActiveSession({
                attachedResources: [...activeSession.attachedResources, resource]
              });
            }
            setDocumentLibraryOpen(false);
            return;
          }
          setDraftAttachments((prev) =>
            prev.some((item) => isSameResource(item, resource)) ? prev : [...prev, resource]
          );
          setDocumentLibraryOpen(false);
        }}
      />

      <ProviderInspector
        open={providerInspectorOpen}
        providers={providers}
        initialProviderId={activeProviderId}
        activeSessionId={activeSession?.id ?? null}
        activeSessionTitle={activeSession?.title ?? null}
        contextUsage={contextUsage}
        turnUsages={turnUsages}
        onClose={() => setProviderInspectorOpen(false)}
        onCapabilitiesUpdated={(caps) => {
          setCapabilitiesByProvider((prev) => ({
            ...prev,
            [caps.providerId]: caps
          }));
        }}
      />
    </section>
  );
}
