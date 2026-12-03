import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import type { GoogleDriveHealthStatus } from "../shared/chat.js";
import type { RelayDatabase } from "./db.js";

/**
 * Upload verification media to the user's Google Drive (Phase 13 / Plan 29).
 *
 * OAuth with the user's own account and the `drive.file` scope: the relay can only see files and
 * folders it created. It therefore creates `system-relay-agent/agent-media` in My Drive itself
 * (remembered in relay_settings), then one folder per day and task/session inside it. The relay,
 * not any sandbox, holds these credentials.
 */

export interface DriveConfig {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  /** Optional: a folder the relay created earlier; otherwise system-relay-agent/agent-media. */
  folderId: string | null;
}

export type FetchFn = typeof fetch;

export interface DriveUploadInput {
  /** Day + subject folder, e.g. "2026-11-30 Landing page". */
  folderName: string;
  fileName: string;
  mimeType: string;
  localPath: string;
  appProperties: Record<string, string>;
}

export interface DriveUploadResult {
  fileId: string;
  webViewLink: string;
  folderLink: string;
}

export interface DriveClient {
  upload(input: DriveUploadInput): Promise<DriveUploadResult>;
  download(fileId: string, range?: string | null): Promise<Response>;
  healthCheck(): Promise<GoogleDriveHealthStatus>;
}

export interface CreateDriveClientOptions {
  /** Retry delays (ms) for transient 429/5xx/network errors. Default [1000, 3000]. */
  retryDelaysMs?: readonly number[];
}

const ROOT_FOLDER_SETTING = "drive_media_folder_id";
const FOLDER_MIME = "application/vnd.google-apps.folder";
const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [1_000, 3_000];

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".webm": "video/webm",
  ".mp4": "video/mp4"
};

/** Maps a verification screenshot/video filename to a safe Content-Type. */
export function verificationMediaMimeType(filename: string, kind: "screenshot" | "video"): string {
  const ext = path.extname(filename).toLowerCase();
  return MIME_BY_EXT[ext] ?? (kind === "video" ? "video/webm" : "image/png");
}

export function loadDriveConfig(env: NodeJS.ProcessEnv = process.env): DriveConfig | null {
  const clientId = env.GOOGLE_DRIVE_CLIENT_ID?.trim();
  const clientSecret = env.GOOGLE_DRIVE_CLIENT_SECRET?.trim();
  const refreshToken = env.GOOGLE_DRIVE_REFRESH_TOKEN?.trim();
  if (!clientId || !clientSecret || !refreshToken) {
    return null;
  }
  return { clientId, clientSecret, refreshToken, folderId: env.GOOGLE_DRIVE_FOLDER_ID?.trim() || null };
}

function escapeQuery(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

class DriveHttpError extends Error {
  readonly status: number;
  readonly detail: string;

  constructor(status: number, detail: string, message?: string) {
    super(message ?? `Google Drive request failed (${status}): ${detail}`);
    this.status = status;
    this.detail = detail;
  }
}

class DrivePermanentError extends Error {}

function isTransientError(error: unknown): boolean {
  if (error instanceof DrivePermanentError) {
    return false;
  }
  if (error instanceof DriveHttpError) {
    return error.status === 429 || (error.status >= 500 && error.status < 600);
  }
  return true;
}

function configuredFolderScopeError(folderId: string): DrivePermanentError {
  return new DrivePermanentError(
    `Configured GOOGLE_DRIVE_FOLDER_ID ("${folderId}") was not found or isn't accessible. Because the relay uses the drive.file scope, it can only write into folders created by this OAuth app — remove GOOGLE_DRIVE_FOLDER_ID from .env so the relay creates system-relay-agent/agent-media automatically.`
  );
}

function explainTokenError(status: number, rawBody: string): Error {
  let code = "";
  let description = "";
  try {
    const parsed = JSON.parse(rawBody) as { error?: unknown; error_description?: unknown };
    code = typeof parsed.error === "string" ? parsed.error : "";
    description = typeof parsed.error_description === "string" ? parsed.error_description : "";
  } catch {
    // Plain text error body.
  }

  if (code === "invalid_grant") {
    return new DrivePermanentError(
      "Google Drive sign-in expired or was revoked (invalid_grant). If your Google Cloud OAuth app is still in Testing mode, refresh tokens expire after 7 days — publish the app in Google Auth Platform and re-run scripts/setup-relay-env.sh."
    );
  }
  if (code === "invalid_client") {
    return new DrivePermanentError(
      "Google Drive OAuth client was rejected (invalid_client). Check GOOGLE_DRIVE_CLIENT_ID and GOOGLE_DRIVE_CLIENT_SECRET in .env."
    );
  }
  const suffix = [code, description].filter(Boolean).join(": ") || rawBody.slice(0, 200);
  const message = `Google sign-in failed (${status})${suffix ? `: ${suffix}` : ". Check the GOOGLE_DRIVE_* keys in .env."}`;
  if (status === 429 || status >= 500) {
    return new DriveHttpError(status, suffix, message);
  }
  return new DrivePermanentError(message);
}

export function createDriveClient(
  config: DriveConfig,
  db: RelayDatabase,
  fetchImpl: FetchFn = fetch,
  options: CreateDriveClientOptions = {}
): DriveClient {
  const retryDelays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  let token: { value: string; expiresAt: number } | null = null;
  const folderCache = new Map<string, { id: string; link: string }>();

  const withRetry = async <T>(fn: () => Promise<T>): Promise<T> => {
    let attempt = 0;
    while (true) {
      try {
        return await fn();
      } catch (error) {
        if (attempt >= retryDelays.length || !isTransientError(error)) {
          throw error;
        }
        const delay = retryDelays[attempt] ?? 0;
        attempt += 1;
        if (delay > 0) {
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
    }
  };

  const accessToken = async (forceRefresh = false): Promise<string> => {
    if (!forceRefresh && token && token.expiresAt > Date.now() + 60_000) {
      return token.value;
    }
    return await withRetry(async () => {
      const response = await fetchImpl("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: config.clientId,
          client_secret: config.clientSecret,
          refresh_token: config.refreshToken,
          grant_type: "refresh_token"
        })
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw explainTokenError(response.status, detail);
      }
      const body = (await response.json()) as { access_token: string; expires_in: number };
      token = { value: body.access_token, expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000 };
      return token.value;
    });
  };

  const api = async <T>(url: string, init: RequestInit = {}): Promise<T> =>
    await withRetry(async () => {
      let currentToken = await accessToken();
      let response = await fetchImpl(url, {
        ...init,
        headers: { Authorization: `Bearer ${currentToken}`, ...(init.headers ?? {}) }
      });
      if (response.status === 401) {
        token = null;
        currentToken = await accessToken(true);
        response = await fetchImpl(url, {
          ...init,
          headers: { Authorization: `Bearer ${currentToken}`, ...(init.headers ?? {}) }
        });
      }
      if (!response.ok) {
        const detail = (await response.text().catch(() => "")).slice(0, 300);
        throw new DriveHttpError(response.status, detail);
      }
      return (await response.json()) as T;
    });

  const findOrCreateFolder = async (name: string, parentId: string | null): Promise<{ id: string; link: string }> => {
    const key = `${parentId ?? "root"}/${name}`;
    const cached = folderCache.get(key);
    if (cached) {
      return cached;
    }
    const q = [
      `name = '${escapeQuery(name)}'`,
      `mimeType = '${FOLDER_MIME}'`,
      "trashed = false",
      `'${parentId ?? "root"}' in parents`
    ].join(" and ");
    const found = await api<{ files: Array<{ id: string; webViewLink?: string }> }>(
      `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,webViewLink)&spaces=drive`
    );
    const folder =
      found.files[0] ??
      (await api<{ id: string; webViewLink?: string }>("https://www.googleapis.com/drive/v3/files?fields=id,webViewLink", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, mimeType: FOLDER_MIME, ...(parentId ? { parents: [parentId] } : {}) })
      }));
    const result = {
      id: folder.id,
      link: folder.webViewLink ?? `https://drive.google.com/drive/folders/${folder.id}`
    };
    folderCache.set(key, result);
    return result;
  };

  const resetManagedFolders = () => {
    folderCache.clear();
    if (!config.folderId) {
      db.setRelaySetting(ROOT_FOLDER_SETTING, "");
    }
  };

  /** system-relay-agent/agent-media, created by the relay once and remembered. */
  const mediaRoot = async (): Promise<string> => {
    if (config.folderId) {
      return config.folderId;
    }
    const stored = db.getRelaySetting(ROOT_FOLDER_SETTING)?.trim();
    if (stored) {
      return stored;
    }
    const top = await findOrCreateFolder("system-relay-agent", null);
    const media = await findOrCreateFolder("agent-media", top.id);
    db.setRelaySetting(ROOT_FOLDER_SETTING, media.id);
    return media.id;
  };

  const streamFileUpload = async (location: string, localPath: string, mimeType: string, size: number) =>
    await withRetry(async () => {
      const stream = fs.createReadStream(localPath);
      try {
        const init: RequestInit & { duplex: "half" } = {
          method: "PUT",
          headers: { "Content-Type": mimeType, "Content-Length": String(size) },
          body: Readable.toWeb(stream) as unknown as NonNullable<RequestInit["body"]>,
          duplex: "half"
        };
        const uploaded = await fetchImpl(location, init);
        if (!uploaded.ok) {
          const detail = (await uploaded.text().catch(() => "")).slice(0, 300);
          throw new DriveHttpError(
            uploaded.status,
            detail,
            `Google Drive upload failed (${uploaded.status})${detail ? `: ${detail}` : ""}`
          );
        }
        return (await uploaded.json()) as { id: string; webViewLink?: string };
      } catch (error) {
        stream.destroy();
        throw error;
      }
    });

  const uploadOnce = async (input: DriveUploadInput): Promise<DriveUploadResult> => {
    const root = await mediaRoot();
    const folder = await findOrCreateFolder(input.folderName, root);
    const size = fs.statSync(input.localPath).size;

    const location = await withRetry(async () => {
      let currentToken = await accessToken();
      const makeInit = (bearer: string): RequestInit => ({
        method: "POST",
        headers: {
          Authorization: `Bearer ${bearer}`,
          "Content-Type": "application/json; charset=UTF-8",
          "X-Upload-Content-Type": input.mimeType,
          "X-Upload-Content-Length": String(size)
        },
        body: JSON.stringify({ name: input.fileName, parents: [folder.id], appProperties: input.appProperties })
      });
      let start = await fetchImpl(
        "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,webViewLink",
        makeInit(currentToken)
      );
      if (start.status === 401) {
        token = null;
        currentToken = await accessToken(true);
        start = await fetchImpl(
          "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,webViewLink",
          makeInit(currentToken)
        );
      }
      const loc = start.headers.get("location");
      if (!start.ok || !loc) {
        const detail = (await start.text().catch(() => "")).slice(0, 300);
        throw new DriveHttpError(
          start.status,
          detail,
          `Google Drive upload couldn't start (${start.status})${detail ? `: ${detail}` : ""}`
        );
      }
      return loc;
    });

    const file = await streamFileUpload(location, input.localPath, input.mimeType, size);
    return {
      fileId: file.id,
      webViewLink: file.webViewLink ?? `https://drive.google.com/file/d/${file.id}/view`,
      folderLink: folder.link
    };
  };

  return {
    async upload(input) {
      try {
        return await uploadOnce(input);
      } catch (error) {
        if (error instanceof DriveHttpError && error.status === 404) {
          if (config.folderId) {
            // Subfolder might have been cached or GOOGLE_DRIVE_FOLDER_ID itself is inaccessible.
            folderCache.clear();
            try {
              return await uploadOnce(input);
            } catch (retryError) {
              if (retryError instanceof DriveHttpError && retryError.status === 404) {
                throw configuredFolderScopeError(config.folderId);
              }
              throw retryError;
            }
          }
          resetManagedFolders();
          return await uploadOnce(input);
        }
        throw error;
      }
    },

    async download(fileId, range) {
      const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`;
      return await withRetry(async () => {
        const makeHeaders = (bearer: string): Record<string, string> => ({
          Authorization: `Bearer ${bearer}`,
          ...(range ? { Range: range } : {})
        });
        let currentToken = await accessToken();
        let response = await fetchImpl(url, { headers: makeHeaders(currentToken) });
        if (response.status === 401) {
          token = null;
          currentToken = await accessToken(true);
          response = await fetchImpl(url, { headers: makeHeaders(currentToken) });
        }
        if (response.ok || response.status === 404 || response.status === 416) {
          return response;
        }
        const detail = (await response.text().catch(() => "")).slice(0, 300);
        throw new DriveHttpError(response.status, detail);
      });
    },

    async healthCheck(): Promise<GoogleDriveHealthStatus> {
      const checkedAt = new Date().toISOString();
      try {
        await accessToken(true);
        let rootId = await mediaRoot();
        let meta: { id: string; name?: string; webViewLink?: string; trashed?: boolean };
        try {
          meta = await api<{ id: string; name?: string; webViewLink?: string; trashed?: boolean }>(
            `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(rootId)}?fields=id,name,webViewLink,trashed`
          );
          if (meta.trashed) {
            throw new DriveHttpError(404, "Folder is in trash");
          }
        } catch (error) {
          if (error instanceof DriveHttpError && error.status === 404) {
            if (config.folderId) {
              throw configuredFolderScopeError(config.folderId);
            }
            resetManagedFolders();
            rootId = await mediaRoot();
            meta = await api<{ id: string; name?: string; webViewLink?: string; trashed?: boolean }>(
              `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(rootId)}?fields=id,name,webViewLink,trashed`
            );
          } else {
            throw error;
          }
        }
        return {
          configured: true,
          ok: true,
          folderId: meta.id,
          folderName: meta.name ?? (config.folderId ? null : "agent-media"),
          folderUrl: meta.webViewLink ?? `https://drive.google.com/drive/folders/${meta.id}`,
          error: null,
          checkedAt
        };
      } catch (error) {
        const fallbackId = config.folderId ?? (db.getRelaySetting(ROOT_FOLDER_SETTING)?.trim() || null);
        return {
          configured: true,
          ok: false,
          folderId: fallbackId,
          folderName: null,
          folderUrl: fallbackId ? `https://drive.google.com/drive/folders/${fallbackId}` : null,
          error: error instanceof Error ? error.message : String(error),
          checkedAt
        };
      }
    }
  };
}

/** "landing-page__abc1234__1-home-desktop.png": traceable back to the task/session and commit. */
export function driveFileName(subject: string, commitSha: string | null, filename: string): string {
  const slug =
    subject
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "session";
  return `${slug}__${commitSha ? commitSha.slice(0, 7) : "nocommit"}__${filename}`;
}
