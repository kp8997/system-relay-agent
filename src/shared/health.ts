export type RuntimeMode = "fake-acp" | "docker-acp";

export interface HealthResponse {
  status: "ok" | "degraded";
  database: "connected" | "error";
  runtimeMode: RuntimeMode;
  user: string;
}

export interface ApiErrorResponse {
  error: "unauthorized" | "forbidden";
  message: string;
}
