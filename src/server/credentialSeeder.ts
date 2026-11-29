import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import type {
  AgentProviderAdapter,
  ProviderCredentialResolution,
  ProviderSeedFile
} from "./providers/index.js";
import type { RelayDatabase } from "./db.js";

/**
 * Agent sign-in from `.env`: on startup, write each provider's credential files into its Docker
 * credential volume, replacing the manual "SSH in and run the login" step on a new server.
 *
 * Files are rewritten only when the `.env` values change (fingerprint kept in relay_settings),
 * so tokens the agent refreshed inside the volume are never overwritten on a plain restart.
 */

export type CredentialSource = "env" | "none";

export interface ProviderCredentialState {
  providerId: string;
  source: CredentialSource;
  /** Every `.env` key the provider understands. */
  envKeys: string[];
  usedEnvKeys: string[];
  /** True when files were written on this start, false when unchanged, null when nothing to seed. */
  seeded: boolean | null;
  error: string | null;
  warnings: string[];
}

export interface SeedFileRequest {
  dockerBin: string;
  image: string;
  volume: string;
  mountPath: string;
  uid: number;
  gid: number;
  file: ProviderSeedFile;
}

export type SeedFileFn = (request: SeedFileRequest) => Promise<void>;

export interface CredentialSeeder {
  seedAll(): Promise<ProviderCredentialState[]>;
  getState(providerId: string): ProviderCredentialState | null;
  /** Secrets to pass to this provider's sandboxes (by name; values via the process env). */
  getContainerSecrets(providerId: string): Record<string, string>;
}

const SAFE_RELATIVE_PATH = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._/-]+$/;
const SAFE_MOUNT_PATH = /^\/[A-Za-z0-9._/-]+$/;
const FINGERPRINT_PREFIX = "credential_fingerprint:";

export function fingerprintResolution(resolution: ProviderCredentialResolution): string {
  const hash = createHash("sha256");
  hash.update(resolution.volume ?? "");
  hash.update("\0");
  hash.update(resolution.mountPath ?? "");
  for (const file of resolution.seedFiles) {
    hash.update("\0");
    hash.update(file.relativePath);
    hash.update("\0");
    hash.update(String(file.mode));
    hash.update("\0");
    hash.update(file.contents);
  }
  return hash.digest("hex");
}

/** Write one file into a named volume through a throwaway, network-less container. */
export const dockerSeedFile: SeedFileFn = async (request) => {
  const { file } = request;
  if (!SAFE_RELATIVE_PATH.test(file.relativePath)) {
    throw new Error(`Unsafe credential path "${file.relativePath}"`);
  }
  if (!SAFE_MOUNT_PATH.test(request.mountPath)) {
    throw new Error(`Unsafe credential mount path "${request.mountPath}"`);
  }
  const target = `${request.mountPath}/${file.relativePath}`;
  const mode = file.mode.toString(8);
  const args = [
    "run",
    "--rm",
    "-i",
    "--network",
    "none",
    "--user",
    `${request.uid}:${request.gid}`,
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges:true",
    "-v",
    `${request.volume}:${request.mountPath}:rw`,
    "--entrypoint",
    "sh",
    request.image,
    "-c",
    'set -e; umask 077; mkdir -p "$(dirname "$1")"; cat > "$1.tmp"; chmod "$2" "$1.tmp"; mv "$1.tmp" "$1"',
    "seed",
    target,
    mode
  ];
  await new Promise<void>((resolve, reject) => {
    const child = spawn(request.dockerBin, args, { stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-2_000);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`Seeding ${file.relativePath} failed (exit ${code}): ${stderr.trim()}`));
      }
    });
    child.stdin.end(file.contents);
  });
};

export function createCredentialSeeder({
  providers,
  env = process.env,
  db,
  sandbox,
  seedFile = dockerSeedFile
}: {
  providers: readonly AgentProviderAdapter[];
  env?: NodeJS.ProcessEnv;
  db: RelayDatabase;
  sandbox: { dockerBin: string; image: string; oauthVolume?: string; uid: number; gid: number };
  seedFile?: SeedFileFn;
}): CredentialSeeder {
  const states = new Map<string, ProviderCredentialState>();
  const secrets = new Map<string, Record<string, string>>();

  // Resolve synchronously so container secrets are available before the first turn.
  const resolutions = new Map<string, ProviderCredentialResolution | null>();
  for (const provider of providers) {
    const spec = provider.credentials;
    const resolution = spec ? spec.resolve(env, { oauthVolume: sandbox.oauthVolume }) : null;
    resolutions.set(provider.id, resolution);
    secrets.set(provider.id, resolution?.containerSecrets ?? {});
    states.set(provider.id, {
      providerId: provider.id,
      source: resolution ? "env" : "none",
      envKeys: [...(spec?.envKeys ?? [])],
      usedEnvKeys: resolution?.usedEnvKeys ?? [],
      seeded: null,
      error: null,
      warnings: resolution?.warnings ?? []
    });
  }

  return {
    async seedAll() {
      for (const provider of providers) {
        const resolution = resolutions.get(provider.id);
        const state = states.get(provider.id)!;
        if (!resolution || resolution.seedFiles.length === 0) {
          continue;
        }
        if (!resolution.volume || !resolution.mountPath) {
          state.error = "Provider didn't name a credential volume";
          continue;
        }
        const fingerprint = fingerprintResolution(resolution);
        const settingKey = `${FINGERPRINT_PREFIX}${provider.id}`;
        if (db.getRelaySetting(settingKey) === fingerprint) {
          state.seeded = false;
          continue;
        }
        try {
          for (const file of resolution.seedFiles) {
            await seedFile({
              dockerBin: sandbox.dockerBin,
              image: sandbox.image,
              volume: resolution.volume,
              mountPath: resolution.mountPath,
              uid: sandbox.uid,
              gid: sandbox.gid,
              file
            });
          }
          db.setRelaySetting(settingKey, fingerprint);
          state.seeded = true;
          state.error = null;
        } catch (error) {
          // Never echo file contents; the message only carries the path and docker stderr.
          state.error = error instanceof Error ? error.message : String(error);
        }
      }
      return [...states.values()].map((state) => ({ ...state }));
    },
    getState(providerId) {
      const state = states.get(providerId);
      return state ? { ...state } : null;
    },
    getContainerSecrets(providerId) {
      return { ...(secrets.get(providerId) ?? {}) };
    }
  };
}
