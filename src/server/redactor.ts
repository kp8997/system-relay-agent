/**
 * Plan 28: server-side secret redactor for broker responses (DB views and container logs).
 *
 * Designed to fail closed: callers wrap serialization in `redactValue` and refuse the response
 * with 500 if redaction throws.
 */

export const DEFAULT_SECRET_ENV_KEYS: readonly string[] = [
  "GITHUB_PAT",
  "SANDBOX_GH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "AGY_OAUTH_TOKEN_B64",
  "GOOGLE_DRIVE_CLIENT_SECRET",
  "GOOGLE_DRIVE_REFRESH_TOKEN",
  "VERIFY_PASS",
  "RELAY_VAPID_PRIVATE_KEY",
  "ADB_PASSWORD",
  "ADB_WALLET_PASSWORD",
  "ADB_HISTORY_PASSWORD"
];

const MIN_LITERAL_SECRET_LENGTH = 6;

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const AUTH_HEADER_RE =
  /\b((?:Proxy-)?Authorization[^\S\r\n]*:[^\S\r\n]*)(?:((?:Bearer|Basic|Token)[^\S\r\n]+)[^\s"',;\r\n]+|([^\r\n"',;]+))/gi;
const SENSITIVE_HEADER_RE =
  /\b((?:Set-)?Cookie|X-Api-Key|X-Auth-Token)([^\S\r\n]*:[^\S\r\n]*)([^\r\n"']+)/gi;
const QUOTED_HEADER_RE =
  /(["'](?:(?:Proxy-)?Authorization|(?:Set-)?Cookie|X-Api-Key|X-Auth-Token)["']\s*:\s*["'])([^"'\r\n]+)(["'])/gi;
const BEARER_TOKEN_RE = /\b(Bearer\s+)(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{8,}/gi;
const URL_CREDENTIALS_RE = /(https?:\/\/)([^/\s:@"'`]+):([^/\s@"'`]+)@/gi;

const TOKEN_PATTERNS: readonly RegExp[] = [
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-(?:ant-[A-Za-z0-9_-]{8,}|[A-Za-z0-9_-]{20,})\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\btskey-[A-Za-z0-9_-]{12,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g
];

export interface RedactorOptions {
  secretValues?: readonly string[];
  env?: NodeJS.ProcessEnv;
}

export interface SecretRedactor {
  redactText(input: string): string;
  redactValue<T>(value: T): T;
}

function normalizeSecretValues(values: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const raw of values) {
    const trimmed = raw.trim();
    if (trimmed.length >= MIN_LITERAL_SECRET_LENGTH) {
      unique.add(trimmed);
    }
  }
  return [...unique].sort((a, b) => b.length - a.length);
}

/** Collects sensitive relay env secrets plus explicit runtime secrets, sorted longest-first. */
export function collectSecretValues(
  env: NodeJS.ProcessEnv = process.env,
  extraSecrets: readonly string[] = []
): string[] {
  const collected: string[] = [];
  for (const key of DEFAULT_SECRET_ENV_KEYS) {
    const value = env[key];
    if (typeof value === "string") {
      collected.push(value);
    }
  }
  for (const extra of extraSecrets) {
    if (typeof extra === "string") {
      collected.push(extra);
    }
  }
  return normalizeSecretValues(collected);
}

/** Creates a fail-closed secret redactor for text and structured JSON payloads. */
export function createSecretRedactor(options: RedactorOptions = {}): SecretRedactor {
  const literalSecrets = options.secretValues
    ? normalizeSecretValues(options.secretValues)
    : options.env
      ? collectSecretValues(options.env)
      : [];

  const redactText = (input: string): string => {
    let out = input.replace(PEM_PRIVATE_KEY_RE, "[REDACTED:PEM]");
    for (const secret of literalSecrets) {
      if (out.includes(secret)) {
        out = out.replaceAll(secret, "[REDACTED]");
      }
    }
    out = out
      .replace(AUTH_HEADER_RE, (_match, prefix: string, scheme: string | undefined) =>
        `${prefix}${scheme ?? ""}[REDACTED]`
      )
      .replace(SENSITIVE_HEADER_RE, "$1$2[REDACTED]")
      .replace(QUOTED_HEADER_RE, "$1[REDACTED]$3")
      .replace(BEARER_TOKEN_RE, "$1[REDACTED]")
      .replace(URL_CREDENTIALS_RE, "$1[REDACTED]@");
    for (const pattern of TOKEN_PATTERNS) {
      out = out.replace(pattern, "[REDACTED]");
    }
    return out;
  };

  const visit = (value: unknown, seen: WeakSet<object>): unknown => {
    if (typeof value === "string") {
      return redactText(value);
    }
    if (value === null || typeof value !== "object") {
      return value;
    }
    if (seen.has(value)) {
      throw new Error("Circular object cannot be redacted");
    }
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        return value.map((item) => visit(item, seen));
      }
      if (value instanceof Date) {
        return new Date(value.getTime());
      }
      const copy: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value)) {
        if (entry !== undefined) {
          copy[key] = visit(entry, seen);
        }
      }
      return copy;
    } finally {
      seen.delete(value);
    }
  };

  return {
    redactText,
    redactValue<T>(value: T): T {
      return visit(value, new WeakSet<object>()) as T;
    }
  };
}
