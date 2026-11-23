import type {
  ChatApiErrorResponse,
  CreateSessionRequest,
  CreateSessionResponse,
  GetSessionResponse,
  ListReposResponse,
  ListSessionsResponse,
  RepoSummary,
  SendMessageResponse,
  SessionEvent,
  SessionRecord
} from "../shared/chat.js";

async function readErrorMessage(response: Response, fallback: string): Promise<string> {
  const body = (await response.json().catch(() => null)) as Partial<ChatApiErrorResponse> | null;
  if (body && typeof body.message === "string" && body.message.length > 0) {
    return body.message;
  }
  return `${fallback} (HTTP ${response.status})`;
}

export async function fetchRepos(signal?: AbortSignal): Promise<RepoSummary[]> {
  const response = await fetch("/api/repos", {
    signal,
    headers: { Accept: "application/json" }
  });
  if (!response.ok) {
    throw new Error(await readErrorMessage(response, "Failed to load repositories"));
  }
  const data = (await response.json()) as ListReposResponse;
  return data.repos;
}

export async function fetchSessions(signal?: AbortSignal): Promise<SessionRecord[]> {
  const response = await fetch("/api/sessions", {
    signal,
    headers: { Accept: "application/json" }
  });
  if (!response.ok) {
    throw new Error(await readErrorMessage(response, "Failed to load sessions"));
  }
  const data = (await response.json()) as ListSessionsResponse;
  return data.sessions;
}

export async function createSession(input: CreateSessionRequest): Promise<SessionRecord> {
  const response = await fetch("/api/sessions", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json"
    },
    body: JSON.stringify(input)
  });
  if (!response.ok) {
    throw new Error(await readErrorMessage(response, "Failed to create session"));
  }
  const data = (await response.json()) as CreateSessionResponse;
  return data.session;
}

export async function fetchSessionDetail(
  sessionId: string,
  signal?: AbortSignal
): Promise<GetSessionResponse> {
  const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, {
    signal,
    headers: { Accept: "application/json" }
  });
  if (!response.ok) {
    throw new Error(await readErrorMessage(response, "Failed to load session"));
  }
  return (await response.json()) as GetSessionResponse;
}

export async function sendSessionMessage(
  sessionId: string,
  content: string
): Promise<SendMessageResponse> {
  const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ content })
  });
  if (!response.ok) {
    throw new Error(await readErrorMessage(response, "Failed to send message"));
  }
  return (await response.json()) as SendMessageResponse;
}

function parseSseDataBlock(block: string): SessionEvent | null {
  const lines = block.split(/\r?\n/);
  const dataLines: string[] = [];

  for (const line of lines) {
    if (!line || line.startsWith(":")) {
      continue;
    }
    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).replace(/^ /, ""));
    }
  }

  if (dataLines.length === 0) {
    return null;
  }
  return JSON.parse(dataLines.join("\n")) as SessionEvent;
}

export interface SubscribeSessionEventsOptions {
  sessionId: string;
  afterEventId?: number;
  signal: AbortSignal;
  onEvent: (event: SessionEvent) => void;
  onError?: (error: Error) => void;
}

export async function subscribeToSessionEvents({
  sessionId,
  afterEventId = 0,
  signal,
  onEvent,
  onError
}: SubscribeSessionEventsOptions): Promise<void> {
  try {
    const query = afterEventId > 0 ? `?after=${afterEventId}` : "";
    const headers: Record<string, string> = {
      Accept: "text/event-stream"
    };
    if (afterEventId > 0) {
      headers["Last-Event-ID"] = String(afterEventId);
    }

    const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/events${query}`, {
      headers,
      signal
    });

    if (!response.ok) {
      throw new Error(await readErrorMessage(response, "Failed to open session event stream"));
    }
    if (!response.body) {
      return;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    const abortReader = () => {
      void reader.cancel().catch(() => {});
    };

    if (signal.aborted) {
      abortReader();
      return;
    }
    signal.addEventListener("abort", abortReader, { once: true });

    try {
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        buffer += decoder.decode(value, { stream: true });

        let boundary = buffer.search(/\r?\n\r?\n/);
        while (boundary !== -1) {
          const match = buffer.slice(boundary).match(/^\r?\n\r?\n/);
          const separatorLength = match ? match[0].length : 2;
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + separatorLength);
          boundary = buffer.search(/\r?\n\r?\n/);

          const event = parseSseDataBlock(block);
          if (event) {
            onEvent(event);
          }
        }
      }
    } finally {
      signal.removeEventListener("abort", abortReader);
      await reader.cancel().catch(() => {});
    }
  } catch (error) {
    if (signal.aborted || (error instanceof DOMException && error.name === "AbortError")) {
      return;
    }
    onError?.(error instanceof Error ? error : new Error(String(error)));
  }
}
