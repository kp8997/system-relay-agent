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

async function requestJson<T>(
  url: string,
  init: RequestInit = {},
  fallbackError = "Request failed"
): Promise<T> {
  const headers = new Headers(init.headers);
  if (!headers.has("Accept")) {
    headers.set("Accept", "application/json");
  }
  if (init.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  const response = await fetch(url, {
    ...init,
    headers
  });
  if (!response.ok) {
    throw new Error(await readErrorMessage(response, fallbackError));
  }
  return (await response.json()) as T;
}

export async function fetchRepos(signal?: AbortSignal): Promise<RepoSummary[]> {
  const data = await requestJson<ListReposResponse>(
    "/api/repos",
    { signal },
    "Failed to load repositories"
  );
  return data.repos;
}

export async function fetchSessions(signal?: AbortSignal): Promise<SessionRecord[]> {
  const data = await requestJson<ListSessionsResponse>(
    "/api/sessions",
    { signal },
    "Failed to load sessions"
  );
  return data.sessions;
}

export async function createSession(input: CreateSessionRequest): Promise<SessionRecord> {
  const data = await requestJson<CreateSessionResponse>(
    "/api/sessions",
    {
      method: "POST",
      body: JSON.stringify(input)
    },
    "Failed to create session"
  );
  return data.session;
}

export async function fetchSessionDetail(
  sessionId: string,
  signal?: AbortSignal
): Promise<GetSessionResponse> {
  return await requestJson<GetSessionResponse>(
    `/api/sessions/${encodeURIComponent(sessionId)}`,
    { signal },
    "Failed to load session"
  );
}

export async function sendSessionMessage(
  sessionId: string,
  content: string
): Promise<SendMessageResponse> {
  return await requestJson<SendMessageResponse>(
    `/api/sessions/${encodeURIComponent(sessionId)}/messages`,
    {
      method: "POST",
      body: JSON.stringify({ content })
    },
    "Failed to send message"
  );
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
