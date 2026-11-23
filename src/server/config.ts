import type { RuntimeMode } from "../shared/health.js";
import {
  DEFAULT_DEV_AUTH_USER,
  normalizeTailscaleUser,
  type TailscaleAuthOptions
} from "./auth.js";

export interface ServerConfig {
  host: string;
  port: number;
  dbPath: string;
  reposRoot: string;
  auth: TailscaleAuthOptions;
  runtimeMode: RuntimeMode;
  staticDir?: string;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

function parseLoopbackHost(rawHost: string | undefined): string {
  const host = rawHost?.trim() || "127.0.0.1";
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(`HOST must be a loopback address (127.0.0.1, ::1, or localhost), got "${host}"`);
  }
  return host;
}

function parsePort(rawPort: string | undefined): number {
  if (!rawPort) {
    return 8787;
  }
  const parsed = Number(rawPort);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid PORT value: "${rawPort}"`);
  }
  return parsed;
}

function parseRuntimeMode(rawMode: string | undefined): RuntimeMode {
  if (!rawMode || rawMode === "fake-acp") {
    return "fake-acp";
  }
  if (rawMode === "docker-acp") {
    return "docker-acp";
  }
  throw new Error(`Invalid RUNTIME_MODE value: "${rawMode}"`);
}

export function loadServerConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const isProduction = env.NODE_ENV === "production";
  const devAuthBypass = env.DEV_AUTH_BYPASS === "true";
  const allowedTailscaleUser = normalizeTailscaleUser(env.ALLOWED_TAILSCALE_USER);

  if (isProduction && devAuthBypass) {
    throw new Error("DEV_AUTH_BYPASS cannot be enabled when NODE_ENV=production");
  }

  if (isProduction && !allowedTailscaleUser) {
    throw new Error("ALLOWED_TAILSCALE_USER must be set when NODE_ENV=production");
  }

  const staticDir = env.STATIC_DIR?.trim();

  return {
    host: parseLoopbackHost(env.HOST),
    port: parsePort(env.PORT),
    dbPath: env.DB_PATH?.trim() || "./data/relay.db",
    reposRoot: env.REPOS_ROOT?.trim() || "./workspace/repos",
    auth: {
      allowedTailscaleUser,
      isProduction,
      devAuthBypass,
      devAuthUser: normalizeTailscaleUser(env.DEV_AUTH_USER) || DEFAULT_DEV_AUTH_USER
    },
    runtimeMode: parseRuntimeMode(env.RUNTIME_MODE?.trim()),
    ...(staticDir ? { staticDir } : {})
  };
}
