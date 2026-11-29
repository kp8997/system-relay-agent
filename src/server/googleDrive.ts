import fs from "node:fs";
import type { RelayDatabase } from "./db.js";

/**
 * Upload verification media to the user's Google Drive (Phase 13).
 *
 * OAuth with the user's own account and the `drive.file` scope: the relay can only see files and
 * folders it created. It therefore creates `system-relay-agent/agent-media` in My Drive itself
 * (remembered in relay_settings), then one folder per day and task/session inside it. The relay,
 * not the sandbox, holds these credentials.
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

export interface DriveClient {
  upload(input: DriveUploadInput): Promise<{ fileId: string; webViewLink: string; folderLink: string }>;
}

const ROOT_FOLDER_SETTING = "drive_media_folder_id";
const FOLDER_MIME = "application/vnd.google-apps.folder";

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

export function createDriveClient(config: DriveConfig, db: RelayDatabase, fetchImpl: FetchFn = fetch): DriveClient {
  let token: { value: string; expiresAt: number } | null = null;
  const folderCache = new Map<string, { id: string; link: string }>();

  const accessToken = async (): Promise<string> => {
    if (token && token.expiresAt > Date.now() + 60_000) {
      return token.value;
    }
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
      throw new Error(`Google sign-in failed (${response.status}). Check the GOOGLE_DRIVE_* keys in .env.`);
    }
    const body = (await response.json()) as { access_token: string; expires_in: number };
    token = { value: body.access_token, expiresAt: Date.now() + body.expires_in * 1000 };
    return token.value;
  };

  const api = async <T>(url: string, init: RequestInit = {}): Promise<T> => {
    const response = await fetchImpl(url, {
      ...init,
      headers: { Authorization: `Bearer ${await accessToken()}`, ...(init.headers ?? {}) }
    });
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 300);
      throw new Error(`Google Drive request failed (${response.status}): ${detail}`);
    }
    return (await response.json()) as T;
  };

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
    const found = await api<{ files: Array<{ id: string; webViewLink: string }> }>(
      `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,webViewLink)&spaces=drive`
    );
    const folder =
      found.files[0] ??
      (await api<{ id: string; webViewLink: string }>("https://www.googleapis.com/drive/v3/files?fields=id,webViewLink", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, mimeType: FOLDER_MIME, ...(parentId ? { parents: [parentId] } : {}) })
      }));
    const result = { id: folder.id, link: folder.webViewLink };
    folderCache.set(key, result);
    return result;
  };

  /** system-relay-agent/agent-media, created by the relay once and remembered. */
  const mediaRoot = async (): Promise<string> => {
    if (config.folderId) {
      return config.folderId;
    }
    const stored = db.getRelaySetting(ROOT_FOLDER_SETTING);
    if (stored) {
      return stored;
    }
    const top = await findOrCreateFolder("system-relay-agent", null);
    const media = await findOrCreateFolder("agent-media", top.id);
    db.setRelaySetting(ROOT_FOLDER_SETTING, media.id);
    return media.id;
  };

  return {
    async upload(input) {
      const root = await mediaRoot();
      const folder = await findOrCreateFolder(input.folderName, root);
      const size = fs.statSync(input.localPath).size;
      // Resumable upload: works for screenshots and multi-MB recordings alike.
      const start = await fetchImpl(
        "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,webViewLink",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${await accessToken()}`,
            "Content-Type": "application/json; charset=UTF-8",
            "X-Upload-Content-Type": input.mimeType,
            "X-Upload-Content-Length": String(size)
          },
          body: JSON.stringify({ name: input.fileName, parents: [folder.id], appProperties: input.appProperties })
        }
      );
      const location = start.headers.get("location");
      if (!start.ok || !location) {
        throw new Error(`Google Drive upload couldn't start (${start.status})`);
      }
      const uploaded = await fetchImpl(location, {
        method: "PUT",
        headers: { "Content-Type": input.mimeType, "Content-Length": String(size) },
        body: fs.readFileSync(input.localPath)
      });
      if (!uploaded.ok) {
        throw new Error(`Google Drive upload failed (${uploaded.status})`);
      }
      const file = (await uploaded.json()) as { id: string; webViewLink: string };
      return { fileId: file.id, webViewLink: file.webViewLink, folderLink: folder.link };
    }
  };
}

/** "landing-page__abc1234__1-home-desktop.png": traceable back to the task/session and commit. */
export function driveFileName(subject: string, commitSha: string | null, filename: string): string {
  const slug = subject
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "session";
  return `${slug}__${commitSha ? commitSha.slice(0, 7) : "nocommit"}__${filename}`;
}
