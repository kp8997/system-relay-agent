import type { ApiErrorResponse, HealthResponse } from "../shared/health.js";

export type HealthState =
  | { kind: "loading" }
  | { kind: "connected"; data: HealthResponse }
  | { kind: "degraded"; data: HealthResponse }
  | { kind: "auth_error"; status: number; message: string }
  | { kind: "unreachable"; message: string };

export type ResolvedHealthState = Exclude<HealthState, { kind: "loading" }>;

export async function fetchHealth(signal?: AbortSignal): Promise<ResolvedHealthState | null> {
  try {
    const response = await fetch("/api/health", {
      signal,
      headers: { Accept: "application/json" }
    });

    const body = (await response.json().catch(() => null)) as
      | HealthResponse
      | ApiErrorResponse
      | null;

    if (response.status === 401 || response.status === 403) {
      const errorMessage =
        body && "message" in body && typeof body.message === "string"
          ? body.message
          : "Missing or unauthorized Tailscale identity header.";
      return {
        kind: "auth_error",
        status: response.status,
        message: errorMessage
      };
    }

    if (body && "status" in body && body.status === "degraded") {
      return {
        kind: "degraded",
        data: body
      };
    }

    if (!response.ok) {
      return {
        kind: "unreachable",
        message: `Relay server responded with HTTP ${response.status}.`
      };
    }

    if (body && "status" in body && body.status === "ok") {
      return {
        kind: "connected",
        data: body
      };
    }

    return {
      kind: "unreachable",
      message: "Unexpected health payload from Relay server."
    };
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      return null;
    }
    return {
      kind: "unreachable",
      message: error instanceof Error ? error.message : "Relay server is unreachable."
    };
  }
}
