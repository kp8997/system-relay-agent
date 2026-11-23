export interface RepoSummary {
  name: string;
}

export interface SessionRecord {
  id: string;
  repoName: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export type ChatRole = "user" | "assistant";

export interface ChatMessage {
  id: string;
  sessionId: string;
  role: ChatRole;
  content: string;
  createdAt: string;
}

export type SessionEventType = "user_message" | "assistant_delta" | "turn_done" | "turn_error";

export interface SessionEventPayloadMap {
  user_message: { message: ChatMessage };
  assistant_delta: { delta: string };
  turn_done: { message: ChatMessage };
  turn_error: { error: string };
}

export type SessionEvent<T extends SessionEventType = SessionEventType> = {
  [K in T]: {
    id: number;
    sessionId: string;
    type: K;
    payload: SessionEventPayloadMap[K];
    createdAt: string;
  };
}[T];

export interface ListReposResponse {
  repos: RepoSummary[];
}

export interface ListSessionsResponse {
  sessions: SessionRecord[];
}

export interface CreateSessionRequest {
  repoName: string;
  title?: string;
}

export interface CreateSessionResponse {
  session: SessionRecord;
}

export interface GetSessionResponse {
  session: SessionRecord;
  messages: ChatMessage[];
  latestEventId?: number;
}

export interface SendMessageRequest {
  content: string;
}

export interface SendMessageResponse {
  status: "completed";
  userMessage: ChatMessage;
  assistantMessage: ChatMessage;
}

export interface ChatApiErrorResponse {
  error: string;
  message: string;
  status?: "error";
  userMessage?: ChatMessage;
}
