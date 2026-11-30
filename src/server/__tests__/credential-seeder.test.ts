import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadProxyConfig } from "../../proxy/server.js";
import { CLAUDE_ALLOWED_PROXY_HOSTS, DEFAULT_ALLOWED_PROXY_HOSTS } from "../../proxy/allowlist.js";
import { createCredentialSeeder, dockerSeedFile, type SeedFileFn } from "../credentialSeeder.js";
import { createDatabase } from "../db.js";
import {
  AGY_OAUTH_TOKEN_ENV_KEY,
  createAgyProviderAdapter,
  decodeBase64Credential,
  type AgentProviderAdapter
} from "../providers/index.js";
import { buildDockerSandboxArgs } from "../sandboxLauncher.js";

const SANDBOX = { dockerBin: "docker", image: "system-relay-sandbox:latest", uid: 1001, gid: 1001 };
const TOKEN_FILE = '{"refresh_token":"1//secret-refresh","client_id":"abc"}';
const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Antigravity sign-in from .env", () => {
  it("decodes the token and targets the oauth volume at the agent's config path", () => {
    const adapter = createAgyProviderAdapter({ defaultOAuthVolume: "system-relay-gemini-oauth" });
    const resolution = adapter.credentials!.resolve({ [AGY_OAUTH_TOKEN_ENV_KEY]: b64(TOKEN_FILE) }, {});
    expect(resolution).toMatchObject({
      volume: "system-relay-gemini-oauth",
      mountPath: "/home/relay-agent/.gemini",
      seedFiles: [{ relativePath: "antigravity-cli/antigravity-oauth-token", contents: TOKEN_FILE, mode: 0o600 }],
      usedEnvKeys: [AGY_OAUTH_TOKEN_ENV_KEY]
    });
    expect(adapter.credentials!.resolve({}, {})).toBeNull();
    expect(decodeBase64Credential("not base64 !!")).toBeNull();
  });

  it("seeds once, skips an unchanged restart, and re-seeds when .env changes", async () => {
    const db = createDatabase(":memory:");
    try {
      const adapter = createAgyProviderAdapter();
      const seedFile = vi.fn<SeedFileFn>(async () => {});
      const run = (token: string) =>
        createCredentialSeeder({
          providers: [adapter],
          env: { [AGY_OAUTH_TOKEN_ENV_KEY]: b64(token) },
          db,
          sandbox: SANDBOX,
          seedFile
        }).seedAll();

      const first = await run(TOKEN_FILE);
      expect(first[0]).toMatchObject({ providerId: "agy", source: "env", seeded: true, error: null });
      expect(seedFile).toHaveBeenCalledTimes(1);
      expect(seedFile.mock.calls[0]![0]).toMatchObject({
        volume: "system-relay-gemini-oauth",
        mountPath: "/home/relay-agent/.gemini",
        uid: 1001
      });

      const restart = await run(TOKEN_FILE);
      expect(restart[0]!.seeded).toBe(false);
      expect(seedFile).toHaveBeenCalledTimes(1);

      await run(TOKEN_FILE.replace("secret-refresh", "rotated"));
      expect(seedFile).toHaveBeenCalledTimes(2);
    } finally {
      db.close();
    }
  });

  it("reports a failed seed without leaking the secret and retries next start", async () => {
    const db = createDatabase(":memory:");
    try {
      const failing = vi.fn<SeedFileFn>(async () => {
        throw new Error("Seeding antigravity-cli/antigravity-oauth-token failed (exit 1): no such image");
      });
      const seeder = createCredentialSeeder({
        providers: [createAgyProviderAdapter()],
        env: { [AGY_OAUTH_TOKEN_ENV_KEY]: b64(TOKEN_FILE) },
        db,
        sandbox: SANDBOX,
        seedFile: failing
      });
      const [state] = await seeder.seedAll();
      expect(state!.error).toMatch(/failed/);
      expect(JSON.stringify(state)).not.toContain("secret-refresh");
      expect(db.getRelaySetting("credential_fingerprint:agy")).toBeNull();
    } finally {
      db.close();
    }
  });

  it("lists the .env key when nothing is configured", () => {
    const db = createDatabase(":memory:");
    try {
      const seeder = createCredentialSeeder({ providers: [createAgyProviderAdapter()], env: {}, db, sandbox: SANDBOX });
      expect(seeder.getState("agy")).toMatchObject({ source: "none", envKeys: [AGY_OAUTH_TOKEN_ENV_KEY] });
    } finally {
      db.close();
    }
  });
});

describe("docker seed command", () => {
  it("writes through a network-less container via stdin, never via argv", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-fake-docker-"));
    tempDirs.push(dir);
    const fakeDocker = path.join(dir, "docker");
    fs.writeFileSync(
      fakeDocker,
      `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/args.txt"\ncat > "${dir}/stdin.txt"\n`,
      { mode: 0o755 }
    );
    await dockerSeedFile({
      dockerBin: fakeDocker,
      image: "system-relay-sandbox:latest",
      volume: "system-relay-gemini-oauth",
      mountPath: "/home/relay-agent/.gemini",
      uid: 1001,
      gid: 1001,
      file: { relativePath: "antigravity-cli/antigravity-oauth-token", contents: TOKEN_FILE, mode: 0o600 }
    });
    const args = fs.readFileSync(path.join(dir, "args.txt"), "utf8").split("\n");
    expect(args).toEqual(expect.arrayContaining(["--network", "none", "--user", "1001:1001", "--cap-drop=ALL"]));
    expect(args).toContain("system-relay-gemini-oauth:/home/relay-agent/.gemini:rw");
    expect(args).toContain("/home/relay-agent/.gemini/antigravity-cli/antigravity-oauth-token");
    expect(args).toContain("600");
    expect(args.join(" ")).not.toContain("secret-refresh");
    expect(fs.readFileSync(path.join(dir, "stdin.txt"), "utf8")).toBe(TOKEN_FILE);
  });

  it("refuses path traversal", async () => {
    await expect(
      dockerSeedFile({
        ...SANDBOX,
        volume: "v",
        mountPath: "/home/relay-agent/.gemini",
        file: { relativePath: "../../etc/passwd", contents: "x", mode: 0o600 }
      })
    ).rejects.toThrow(/Unsafe credential path/);
  });
});

describe("provider secrets in the sandbox", () => {
  it("forwards secrets by name only, never the value", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "relay-secrets-"));
    tempDirs.push(root);
    for (const dir of ["repos/alpha/.git", "context", "uploaded_documents"]) {
      fs.mkdirSync(path.join(root, dir), { recursive: true });
    }
    const adapter: AgentProviderAdapter = {
      ...createAgyProviderAdapter(),
      id: "secretive"
    };
    const args = buildDockerSandboxArgs(
      {
        provider: adapter,
        reposRoot: path.join(root, "repos"),
        contextRoot: path.join(root, "context"),
        uploadedDocsRoot: path.join(root, "uploaded_documents"),
        secretEnvNames: ["CLAUDE_CODE_OAUTH_TOKEN"]
      },
      { repoName: "alpha", attachedResources: [] }
    );
    const index = args.indexOf("CLAUDE_CODE_OAUTH_TOKEN");
    expect(index).toBeGreaterThan(0);
    expect(args[index - 1]).toBe("-e");
    expect(args.join(" ")).not.toMatch(/CLAUDE_CODE_OAUTH_TOKEN=/);

    expect(() =>
      buildDockerSandboxArgs(
        {
          provider: adapter,
          reposRoot: path.join(root, "repos"),
          contextRoot: path.join(root, "context"),
          uploadedDocsRoot: path.join(root, "uploaded_documents"),
          secretEnvNames: ["bad name; rm -rf"]
        },
        { repoName: "alpha", attachedResources: [] }
      )
    ).toThrow(/Invalid provider secret name/);
  });
});

describe("per-provider egress allowlist", () => {
  it("defaults to Antigravity's hosts only (plus developer hosts unless off)", () => {
    expect(loadProxyConfig({ PROXY_DEVELOPER_HOSTS: "off" }).allowedHosts).toEqual([...DEFAULT_ALLOWED_PROXY_HOSTS]);
    expect(loadProxyConfig({}).allowedHosts).not.toContain("api.anthropic.com");
  });

  it("adds Anthropic hosts only when Claude is enabled", () => {
    const hosts = loadProxyConfig({ PROXY_PROVIDERS: "agy,claude" }).allowedHosts;
    for (const host of [...DEFAULT_ALLOWED_PROXY_HOSTS, ...CLAUDE_ALLOWED_PROXY_HOSTS]) {
      expect(hosts).toContain(host);
    }
    expect(loadProxyConfig({ PROXY_PROVIDERS: "claude" }).allowedHosts).not.toContain(
      "generativelanguage.googleapis.com"
    );
  });

  it("rejects unknown providers", () => {
    expect(() => loadProxyConfig({ PROXY_PROVIDERS: "agy,nope" })).toThrow(/Unknown provider "nope"/);
  });
});

describe("verification proxy port", () => {
  it("is off by default and adds the npm registry only on its own port", () => {
    expect(loadProxyConfig({}).verify).toBeNull();
    const config = loadProxyConfig({ PROXY_PORT: "3128", VERIFY_PROXY_PORT: "3129", PROXY_DEVELOPER_HOSTS: "off" });
    expect(config.allowedHosts).not.toContain("registry.npmjs.org");
    expect(config.verify).toEqual({
      port: 3129,
      allowedHosts: [...DEFAULT_ALLOWED_PROXY_HOSTS, "registry.npmjs.org"]
    });
    expect(() => loadProxyConfig({ PROXY_PORT: "3128", VERIFY_PROXY_PORT: "3128" })).toThrow(/must differ/);
  });
});
