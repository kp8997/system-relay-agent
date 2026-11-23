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

export function createTailscaleAuthMiddleware(
  options: TailscaleAuthOptions
): MiddlewareHandler<{ Variables: AuthVariables }> {
  const allowedUser = normalizeTailscaleUser(options.allowedTailscaleUser);
  const fallbackDevUser = normalizeTailscaleUser(options.devAuthUser) || DEFAULT_DEV_AUTH_USER;

  return async (c, next) => {
    const headerLogin = normalizeTailscaleUser(c.req.header("Tailscale-User-Login"));

    if (!headerLogin) {
      if (options.devAuthBypass && !options.isProduction) {
        c.set("tailscaleUser", fallbackDevUser);
        await next();
        return;
      }

      const body: ApiErrorResponse = {
        error: "unauthorized",
        message: "Missing Tailscale-User-Login header"
      };
      return c.json(body, 401);
    }

    if (!allowedUser || headerLogin !== allowedUser) {
      const body: ApiErrorResponse = {
        error: "forbidden",
        message: "Tailscale user is not authorized"
      };
      return c.json(body, 403);
    }

    c.set("tailscaleUser", headerLogin);
    await next();
  };
}
