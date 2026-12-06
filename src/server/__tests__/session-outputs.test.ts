import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import type { GetSessionResponse, ListArtifactsResponse } from "../../shared/chat.js";
import type { AgentRuntime } from "../acpRuntime.js";
import { createRelayApp } from "../app.js";
import { loadSandboxConfig, loadServerConfig, type ServerConfig } from "../config.js";
import { createDatabase } from "../db.js";
import {
  assertPathWithinScope,
  classifyPermissionRequest,
  PathGuardError,
  type SessionPathScope
} from "../pathGuard.js";
import { buildDockerSandboxArgs } from "../sandboxLauncher.js";
import {
  buildOutputArtifactCandidates,
  contentDispositionHeader,
  findChangedOutputs,
  resolveOutputArtifactFile,
  SessionOutputsError
} from "../sessionOutputs.js";

const AUTH_HEADERS = { "Tailscale-User-Login": "owner@example.com" };
const PDF_BYTES = Buffer.from("%PDF-1.4\n% fake cv\n%%EOF\n", "utf8");

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function createTestConfig(reposRoot: string, sessionOutputsRoot: string): ServerConfig {
  return {
    host: "127.0.0.1",
    port: 8787,
    dbPath: ":memory:",
    reposRoot,
    sessionOutputsRoot,
    auth: {
      allowedTailscaleUser: "owner@example.com",
      isProduction: false,
      devAuthBypass: false,
      devAuthUser: "dev@local.tailnet"
    },
    runtimeMode: "fake-acp",
    sandbox: {
      ...loadSandboxConfig({}),
      contextRoot: makeTempDir("relay-out-context-"),
      uploadedDocsRoot: makeTempDir("relay-out-docs-")
    }
  };
}

async function waitForTurn(
  app: ReturnType<typeof createRelayApp>,
  sessionId: string,
  minArtifacts: number
): Promise<GetSessionResponse> {
  let detail: GetSessionResponse | null = null;
  for (let i = 0; i < 80; i += 1) {
    const res = await app.request(`/api/sessions/${sessionId}`, { headers: AUTH_HEADERS });
    detail = (await res.json()) as GetSessionResponse;
    if (!detail.activeTurn && (detail.artifactCount ?? 0) >= minArtifacts) {
      return detail;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return detail!;
}

async function sendMessage(
  app: ReturnType<typeof createRelayApp>,
  sessionId: string,
  content: string
): Promise<void> {
  const res = await app.request(`/api/sessions/${sessionId}/messages`, {
    method: "POST",
    headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
    body: JSON.stringify({ content })
  });
  expect(res.status).toBe(202);
}

describe("Plan 34: session output files", () => {
  it("captures files the agent made as downloadable output artifacts, once per version", async () => {
    const reposRoot = makeTempDir("relay-out-repos-");
    const outputsRoot = makeTempDir("relay-out-outputs-");
    const repoDir = path.join(reposRoot, "demo-app");
    fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
    execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });

    let turn = 0;
    const db = createDatabase(":memory:");
    const stubRuntime: AgentRuntime = {
      async runTurn(input) {
        turn += 1;
        const outputsDir = path.join(outputsRoot, input.sessionId!);
        if (turn === 1) {
          fs.writeFileSync(path.join(outputsDir, "cv.pdf"), PDF_BYTES);
          fs.mkdirSync(path.join(outputsDir, "charts"), { recursive: true });
          fs.writeFileSync(path.join(outputsDir, "charts", "skills.png"), Buffer.from([0x89, 0x50]));
          fs.writeFileSync(path.join(outputsDir, "page.html"), "<script>alert(1)</script>");
          fs.writeFileSync(path.join(outputsDir, ".hidden"), "skip me");
          // Deliverable written to the repo is captured; code edits are not.
          fs.writeFileSync(path.join(repoDir, "report.pdf"), PDF_BYTES);
          fs.writeFileSync(path.join(repoDir, "src", "index.ts"), "export {};\n");
        } else if (turn === 3) {
          // Rewritten with new content: a new version.
          fs.writeFileSync(path.join(outputsDir, "cv.pdf"), Buffer.concat([PDF_BYTES, PDF_BYTES]));
        }
        return { fullText: `Turn ${turn} done.` };
      },
      async close() {}
    };

    const app = createRelayApp({
      config: createTestConfig(reposRoot, outputsRoot),
      db,
      runtime: stubRuntime
    });

    const createRes = await app.request("/api/sessions", {
      method: "POST",
      headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
      body: JSON.stringify({ repoName: "demo-app", title: "CV" })
    });
    expect(createRes.status).toBe(201);
    const { session } = (await createRes.json()) as { session: { id: string } };

    await sendMessage(app, session.id, "Make my CV as a PDF.");
    await waitForTurn(app, session.id, 4);

    const listRes = await app.request(`/api/artifacts?sessionId=${session.id}&kind=output`, {
      headers: AUTH_HEADERS
    });
    expect(listRes.status).toBe(200);
    const { artifacts } = (await listRes.json()) as ListArtifactsResponse;
    const byPath = new Map(artifacts.map((a) => [`${a.location}:${a.filePath}`, a]));
    expect([...byPath.keys()].sort()).toEqual([
      "outputs:charts/skills.png",
      "outputs:cv.pdf",
      "outputs:page.html",
      "repo:report.pdf"
    ]);
    const cv = byPath.get("outputs:cv.pdf")!;
    expect(cv).toMatchObject({
      kind: "output",
      title: "cv.pdf",
      mimeType: "application/pdf",
      sizeBytes: PDF_BYTES.length
    });
    expect(cv.messageId).toBeTruthy();

    // Download: attachment with the bytes.
    const dl = await app.request(`/api/artifacts/${cv.id}/download`, { headers: AUTH_HEADERS });
    expect(dl.status).toBe(200);
    expect(dl.headers.get("content-type")).toBe("application/pdf");
    expect(dl.headers.get("content-disposition")).toContain('attachment; filename="cv.pdf"');
    expect(Buffer.from(await dl.arrayBuffer()).equals(PDF_BYTES)).toBe(true);

    // Inline preview for a PDF (no sandbox CSP, which would block the browser's viewer).
    const inline = await app.request(`/api/artifacts/${cv.id}/download?inline=1`, {
      headers: AUTH_HEADERS
    });
    expect(inline.headers.get("content-disposition")).toMatch(/^inline;/);
    expect(inline.headers.get("content-security-policy")).toBeNull();

    // Script-capable types are never inline, and are sandboxed.
    const html = byPath.get("outputs:page.html")!;
    const htmlRes = await app.request(`/api/artifacts/${html.id}/download?inline=1`, {
      headers: AUTH_HEADERS
    });
    expect(htmlRes.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(htmlRes.headers.get("content-security-policy")).toContain("sandbox");
    expect(htmlRes.headers.get("x-content-type-options")).toBe("nosniff");

    // Repo deliverables download from the repo.
    const repoPdf = byPath.get("repo:report.pdf")!;
    const repoRes = await app.request(`/api/artifacts/${repoPdf.id}/download`, {
      headers: AUTH_HEADERS
    });
    expect(repoRes.status).toBe(200);

    // A turn that changes nothing adds nothing.
    await sendMessage(app, session.id, "Thanks!");
    await waitForTurn(app, session.id, 4);
    expect(db.listArtifacts({ sessionId: session.id, kind: "output" })).toHaveLength(4);

    // A rewritten file is captured again as a new version.
    await sendMessage(app, session.id, "Make it two pages.");
    await waitForTurn(app, session.id, 5);
    const cvVersions = db
      .listArtifacts({ sessionId: session.id, kind: "output" })
      .filter((a) => a.filePath === "cv.pdf");
    expect(cvVersions).toHaveLength(2);

    // A file removed from disk answers 410 Gone.
    fs.rmSync(path.join(outputsRoot, session.id, "charts", "skills.png"));
    const png = byPath.get("outputs:charts/skills.png")!;
    const goneRes = await app.request(`/api/artifacts/${png.id}/download`, { headers: AUTH_HEADERS });
    expect(goneRes.status).toBe(410);

    // Non-file artifacts download their text; unknown kinds are rejected.
    const badKind = await app.request(`/api/artifacts?kind=binary`, { headers: AUTH_HEADERS });
    expect(badKind.status).toBe(400);

    // Deleting the session removes its outputs folder.
    const delRes = await app.request(`/api/sessions/${session.id}`, {
      method: "DELETE",
      headers: AUTH_HEADERS
    });
    expect(delRes.status).toBe(200);
    expect(fs.existsSync(path.join(outputsRoot, session.id))).toBe(false);

    db.close();
  });

  it("refuses download paths that escape the outputs folder, including via symlinks", () => {
    const outputsRoot = makeTempDir("relay-out-escape-");
    const outside = makeTempDir("relay-out-secret-");
    fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
    const sessionDir = path.join(outputsRoot, "sess-1");
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(sessionDir, "link.txt"));

    const base = { kind: "output" as const, sessionId: "sess-1", location: "outputs" as const };
    const options = { outputsRoot, repoPath: null };
    expect(() => resolveOutputArtifactFile({ ...base, filePath: "../x" }, options)).toThrow(
      SessionOutputsError
    );
    expect(() => resolveOutputArtifactFile({ ...base, filePath: "/etc/passwd" }, options)).toThrow(
      SessionOutputsError
    );
    expect(() => resolveOutputArtifactFile({ ...base, filePath: "link.txt" }, options)).toThrow(
      /escapes/
    );
    expect(() =>
      resolveOutputArtifactFile({ ...base, sessionId: "../sess-1", filePath: "a.txt" }, options)
    ).toThrow(SessionOutputsError);
  });

  it("dedupes by path, size and mtime, and ignores hidden entries and symlinks", () => {
    const dir = makeTempDir("relay-out-scan-");
    fs.writeFileSync(path.join(dir, "a.pdf"), PDF_BYTES);
    fs.writeFileSync(path.join(dir, ".secret"), "x");
    fs.mkdirSync(path.join(dir, ".cache"));
    fs.writeFileSync(path.join(dir, ".cache", "b.pdf"), PDF_BYTES);
    fs.symlinkSync(path.join(dir, "a.pdf"), path.join(dir, "link.pdf"));
    fs.writeFileSync(path.join(dir, "empty.txt"), "");

    const files = findChangedOutputs(dir, 0);
    expect(files.map((f) => f.relPath)).toEqual(["a.pdf"]);
    const [first] = buildOutputArtifactCandidates(files);
    const [again] = buildOutputArtifactCandidates(findChangedOutputs(dir, 0));
    expect(again!.sourceHash).toBe(first!.sourceHash);
    expect(findChangedOutputs(dir, Date.now() + 60_000)).toEqual([]);
  });

  it("encodes non-ASCII download names safely", () => {
    expect(contentDispositionHeader("attachment", 'Lý lịch "CV".pdf')).toBe(
      `attachment; filename="L_ l_ch _CV_.pdf"; filename*=UTF-8''L%C3%BD%20l%E1%BB%8Bch%20%22CV%22.pdf`
    );
    expect(contentDispositionHeader("inline", "it's (1).pdf")).toContain(
      "filename*=UTF-8''it%27s%20%281%29.pdf"
    );
  });
});

describe("Plan 34: Path Guard outputs zone", () => {
  function fixtures() {
    const base = makeTempDir("relay-out-guard-");
    const roots = {
      reposRoot: path.join(base, "repos"),
      contextRoot: path.join(base, "context"),
      uploadedDocsRoot: path.join(base, "docs")
    };
    fs.mkdirSync(path.join(roots.reposRoot, "app-a"), { recursive: true });
    fs.mkdirSync(path.join(roots.contextRoot, "team"), { recursive: true });
    fs.mkdirSync(roots.uploadedDocsRoot, { recursive: true });
    const outputsDir = path.join(base, "outputs", "sess-1");
    fs.mkdirSync(outputsDir, { recursive: true });
    return { roots, outputsDir };
  }

  it("lets a no-repo session write only inside /workspace/outputs", () => {
    const { roots, outputsDir } = fixtures();
    const scope: SessionPathScope = {
      roots,
      repoName: null,
      attachedResources: [{ zone: "context", path: "team" }],
      sessionOutputsDir: outputsDir
    };

    expect(assertPathWithinScope("/workspace/outputs/cv.pdf", "write", scope)).toBe(
      path.join(fs.realpathSync(outputsDir), "cv.pdf")
    );
    expect(() => assertPathWithinScope("/workspace/outputs/.env", "write", scope)).toThrow(
      PathGuardError
    );
    expect(() => assertPathWithinScope("/workspace/context/team/x.md", "write", scope)).toThrow(
      PathGuardError
    );

    const writeCv = classifyPermissionRequest(
      { toolCall: { kind: "edit", title: "Write", rawInput: { file_path: "/workspace/outputs/cv.pdf" } } },
      scope
    );
    expect(writeCv.action).toBe("prompt");

    const writeContext = classifyPermissionRequest(
      { toolCall: { kind: "edit", title: "Write", rawInput: { file_path: "/workspace/context/team/x.md" } } },
      scope
    );
    expect(writeContext.action).toBe("auto_deny");

    const shellIntoOutputs = classifyPermissionRequest(
      {
        toolCall: {
          kind: "execute",
          title: "Bash",
          rawInput: { command: "cd /workspace/outputs && python3 make_cv.py" }
        }
      },
      scope
    );
    expect(shellIntoOutputs.action).toBe("prompt");

    // Without an outputs folder, no-repo sessions stay read-only.
    const noOutputs = classifyPermissionRequest(
      { toolCall: { kind: "edit", title: "Write", rawInput: { file_path: "/workspace/outputs/cv.pdf" } } },
      { roots, repoName: null, attachedResources: [{ zone: "context", path: "team" }] }
    );
    expect(noOutputs.action).toBe("auto_deny");
  });

  it("allows the .scratch and .verify folders in outputs but no other hidden path", () => {
    const { roots, outputsDir } = fixtures();
    const scope: SessionPathScope = {
      roots,
      repoName: "app-a",
      attachedResources: [],
      sessionOutputsDir: outputsDir
    };
    const outputsReal = fs.realpathSync(outputsDir);

    expect(assertPathWithinScope("/workspace/outputs/.scratch/cv-1.png", "write", scope)).toBe(
      path.join(outputsReal, ".scratch", "cv-1.png")
    );
    expect(assertPathWithinScope("/workspace/outputs/.scratch/cv-1.png", "read", scope)).toBe(
      path.join(outputsReal, ".scratch", "cv-1.png")
    );
    // Verification captures: the session's own folder, reachable from a worktree too.
    expect(assertPathWithinScope("/workspace/outputs/.verify/1-desktop.png", "write", scope)).toBe(
      path.join(outputsReal, ".verify", "1-desktop.png")
    );
    const recordFromWorktree = classifyPermissionRequest(
      {
        toolCall: {
          kind: "execute",
          title: "Bash",
          rawInput: {
            command:
              "cd /workspace/repos/app-a/.worktrees/feat && mkdir -p /workspace/outputs/.verify && node /workspace/outputs/.verify/rec.mjs"
          }
        }
      },
      scope
    );
    expect(recordFromWorktree.action).toBe("prompt");
    for (const target of [
      "/workspace/outputs/.verify/.env",
      "/workspace/outputs/.scratch/.env",
      "/workspace/outputs/.scratch/x/.git/config",
      "/workspace/outputs/.other/x.png",
      "/workspace/repos/app-a/.scratch/x.png"
    ]) {
      expect(() => assertPathWithinScope(target, "write", scope)).toThrow(PathGuardError);
    }

    const render = classifyPermissionRequest(
      {
        toolCall: {
          kind: "execute",
          title: "Bash",
          rawInput: {
            command: "mkdir -p /workspace/outputs/.scratch && pdftoppm -png -r 80 /workspace/outputs/cv.pdf /workspace/outputs/.scratch/cv"
          }
        }
      },
      scope
    );
    expect(render.action).toBe("prompt");
  });

  it("refuses a symlink in the outputs folder that points outside it", () => {
    const { roots, outputsDir } = fixtures();
    const outside = makeTempDir("relay-out-guard-outside-");
    fs.symlinkSync(outside, path.join(outputsDir, "escape"));
    const scope: SessionPathScope = {
      roots,
      repoName: "app-a",
      attachedResources: [],
      sessionOutputsDir: outputsDir
    };
    expect(() => assertPathWithinScope("/workspace/outputs/escape/x.txt", "write", scope)).toThrow(
      PathGuardError
    );
  });
});

describe("Plan 34: sandbox mount and schema migration", () => {
  it("mounts the session outputs folder read-write and grants it to the agent", () => {
    const base = makeTempDir("relay-out-sandbox-");
    const reposRoot = path.join(base, "repos");
    fs.mkdirSync(path.join(reposRoot, "alpha"), { recursive: true });
    const outputsRoot = path.join(base, "outputs");
    let additionalDirectories: string[] | undefined;
    let addDirsSeen: readonly string[] = [];
    const args = buildDockerSandboxArgs(
      {
        reposRoot,
        sessionOutputsRoot: outputsRoot,
        provider: {
          id: "test",
          buildLaunchSpec(ctx: { addDirs: readonly string[] }) {
            addDirsSeen = ctx.addDirs;
            return { command: ["agent"], volumeMounts: [], additionalDirectories: [...ctx.addDirs] };
          }
        } as unknown as NonNullable<Parameters<typeof buildDockerSandboxArgs>[0]["provider"]>,
        onLaunchSpec: (spec) => {
          additionalDirectories = spec.additionalDirectories;
        }
      },
      { sessionId: "sess-out-1", repoName: "alpha", mode: "execute" }
    );
    const hostDir = path.join(path.resolve(outputsRoot), "sess-out-1");
    expect(fs.existsSync(hostDir)).toBe(true);
    expect(args).toEqual(expect.arrayContaining([`${hostDir}:/workspace/outputs:rw`]));
    expect(addDirsSeen).toContain("/workspace/outputs");
    expect(additionalDirectories).toContain("/workspace/outputs");
  });

  it("defaults SESSION_OUTPUTS_ROOT next to the other workspace folders", () => {
    expect(loadServerConfig({}).sessionOutputsRoot).toBe("./workspace/session_outputs");
    expect(loadServerConfig({ SESSION_OUTPUTS_ROOT: "/srv/w/session_outputs" }).sessionOutputsRoot).toBe(
      "/srv/w/session_outputs"
    );
  });

  it("upgrades an existing artifacts table losslessly to allow output files", () => {
    const dir = makeTempDir("relay-out-migrate-");
    const dbPath = path.join(dir, "relay.db");
    const first = createDatabase(dbPath);
    const session = first.createSession({ repoName: "demo", title: "Old" });
    first.upsertArtifact({
      sessionId: session.id,
      messageId: null,
      repoName: "demo",
      kind: "plan",
      title: "Old plan",
      filePath: null,
      content: "# Old plan",
      sourceHash: "old-hash"
    });
    first.close();

    // Recreate the pre-Plan-34 table shape (no 'output' kind, no file columns).
    const raw = new Database(dbPath);
    raw.pragma("foreign_keys = OFF");
    raw.exec(`
      CREATE TABLE artifacts_old (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
        repo_name TEXT,
        kind TEXT NOT NULL CHECK (kind IN ('file', 'mermaid', 'plan')),
        title TEXT NOT NULL,
        file_path TEXT,
        content TEXT NOT NULL,
        source_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      INSERT INTO artifacts_old
        SELECT id, session_id, message_id, repo_name, kind, title, file_path, content, source_hash, created_at
        FROM artifacts;
      DROP TABLE artifacts;
      ALTER TABLE artifacts_old RENAME TO artifacts;
    `);
    raw.close();

    const upgraded = createDatabase(dbPath);
    const kept = upgraded.listArtifacts({ sessionId: session.id });
    expect(kept.map((a) => a.title)).toEqual(["Old plan"]);
    expect(upgraded.listArtifacts({ sessionId: session.id, query: "Old" })).toHaveLength(1);
    const saved = upgraded.upsertArtifact({
      sessionId: session.id,
      messageId: null,
      repoName: "demo",
      kind: "output",
      title: "cv.pdf",
      filePath: "cv.pdf",
      content: "cv.pdf (application/pdf)",
      sourceHash: "new-hash",
      location: "outputs",
      sizeBytes: 42,
      mimeType: "application/pdf"
    });
    expect(saved).toMatchObject({ kind: "output", location: "outputs", sizeBytes: 42 });
    expect(upgraded.hasSessionArtifactSource(session.id, "new-hash")).toBe(true);
    expect(upgraded.hasSessionArtifactSource(session.id, "missing")).toBe(false);
    upgraded.close();
  });
});
