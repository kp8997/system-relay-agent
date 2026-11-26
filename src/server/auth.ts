import type { MiddlewareHandler } from "hono";
import type { ApiErrorResponse } from "../shared/health.js";

export const DEFAULT_DEV_AUTH_USER = "dev@local.tailnet";

export interface TailscaleAuthOptions {
  allowedTailscaleUser: string;
  isProduction: boolean;
  devAuthBypass: boolean;
  devAuthUser: string;
}

export type AuthVariables = {
  tailscaleUser: string;
};

export function normalizeTailscaleUser(value: string | undefined): string {
  return value?.trim().toLowerCase() ?? "";
}

export type TailscaleAuthResult =
  | { ok: true; user: string }
  | { ok: false; status: 401 | 403; error: "unauthorized" | "forbidden"; message: string };

/**
 * Validates `Tailscale-User-Login` consistently across Hono HTTP middleware
 * and WebSocket upgrade handlers.
 */
export function authorizeTailscaleHeader(
  rawHeaderLogin: string | undefined,
  options: TailscaleAuthOptions
): TailscaleAuthResult {
  const allowedUser = normalizeTailscaleUser(options.allowedTailscaleUser);
  const fallbackDevUser = normalizeTailscaleUser(options.devAuthUser) || DEFAULT_DEV_AUTH_USER;
  const headerLogin = normalizeTailscaleUser(rawHeaderLogin);

  if (!headerLogin) {
    if (options.devAuthBypass && !options.isProduction) {
      return { ok: true, user: fallbackDevUser };
    }
    return {
      ok: false,
      status: 401,
      error: "unauthorized",
      message: "Missing Tailscale-User-Login header"
    };
  }

  if (!allowedUser || headerLogin !== allowedUser) {
    return {
      ok: false,
      status: 403,
      error: "forbidden",
      message: "Tailscale user is not authorized"
    };
  }

  return { ok: true, user: headerLogin };
}

export function createTailscaleAuthMiddleware(
  options: TailscaleAuthOptions
): MiddlewareHandler<{ Variables: AuthVariables }> {
  return async (c, next) => {
    const authResult = authorizeTailscaleHeader(c.req.header("Tailscale-User-Login"), options);
    if (!authResult.ok) {
      const body: ApiErrorResponse = {
        error: authResult.error,
        message: authResult.message
      };
      return c.json(body, authResult.status);
    }

    c.set("tailscaleUser", authResult.user);
    await next();
  };
}
