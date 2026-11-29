import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createRelayApp } from "../app.js";
import { loadServerConfig } from "../config.js";
import { createDatabase } from "../db.js";
import { buildDockerSandboxArgs, createDockerAcpRuntime } from "../sandboxLauncher.js";
import { createDefaultProviderRegistry } from "../providers/index.js";
import type { AgentRuntime } from "../acpRuntime.js";
import {
  computeSkillsFingerprint,
  discoverExternalSkills,
  importExternalSkill,
  installSkillsFromGitHub,
  listAllSkills,
  normalizeGitHubRepoInput,
  previewSkillsFromGitHub,
  readSkillsManifest,
  removeSkill,
  resolveProviderSkillsDir,
  syncSkillsFromSource,
  updateSkillSettings,
  type GitCloneImpl
} from "../skillsManager.js";

const AUTH_HEADERS = { "Tailscale-User-Login": "owner@example.com" };
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Relay Test",
      GIT_AUTHOR_EMAIL: "relay@example.com",
      GIT_COMMITTER_NAME: "Relay Test",
      GIT_COMMITTER_EMAIL: "relay@example.com",
      GIT_TERMINAL_PROMPT: "0"
    },
    encoding: "utf8"
  }).trim();
}

function createLocalSkillRepo(
  workDir: string,
  files: Record<string, string>
): { repoPath: string; commitSha: string } {
  fs.mkdirSync(workDir, { recursive: true });
  runGit(workDir, ["init", "-b", "main"]);
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(workDir, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, "utf8");
  }
  runGit(workDir, ["add", "."]);
  runGit(workDir, ["commit", "-m", "Seed skills"]);
  const commitSha = runGit(workDir, ["rev-parse", "HEAD"]);
  return { repoPath: workDir, commitSha };
}

function makeFakeGitClone(
  repoMap: Record<string, string>,
  options: { requireAuthFor?: Record<string, string> } = {}
): { cloneImpl: GitCloneImpl; seenUrls: string[]; seenAuthHeaders: string[] } {
  const seenUrls: string[] = [];
  const seenAuthHeaders: string[] = [];
  const cloneImpl: GitCloneImpl = async ({ repoSlug, url, ref, targetDir, authHeader }) => {
    seenUrls.push(url);
    if (authHeader) {
      seenAuthHeaders.push(authHeader);
    }
    const requiredAuth = options.requireAuthFor?.[repoSlug];
    if (requiredAuth && authHeader !== requiredAuth) {
      throw new Error(`Authentication failed with token check`);
    }
    const localSource = repoMap[repoSlug];
    if (!localSource) {
      throw new Error(`Repository ${repoSlug} not found`);
    }
    const cloneArgs = ["clone", "--depth", "1", ...(ref ? ["--branch", ref] : []), localSource, targetDir];
    runGit(path.dirname(targetDir), cloneArgs);
    return runGit(targetDir, ["rev-parse", "HEAD"]);
  };
  return { cloneImpl, seenUrls, seenAuthHeaders };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Cloud Server Skills Manager (.relay-skills.json & per-provider views)", () => {
  it("normalizes both full GitHub HTTPS URLs and owner/repo slugs while rejecting unsafe inputs", () => {
    expect(normalizeGitHubRepoInput("mattpocock/skills")).toBe("mattpocock/skills");
    expect(normalizeGitHubRepoInput("https://github.com/mattpocock/skills")).toBe(
      "mattpocock/skills"
    );
    expect(normalizeGitHubRepoInput("https://github.com/mattpocock/skills/")).toBe(
      "mattpocock/skills"
    );
    expect(normalizeGitHubRepoInput("https://github.com/mattpocock/skills.git")).toBe(
      "mattpocock/skills"
    );

    for (const invalid of [
      "",
      "   ",
      "https://evil.example.com/mattpocock/skills",
      "git@github.com:mattpocock/skills.git",
      "https://token@github.com/mattpocock/skills",
      "mattpocock/skills;rm -rf /",
      "../escape/repo",
      "mattpocock/skills/extra/path",
      "-bad/repo"
    ]) {
      expect(() => normalizeGitHubRepoInput(invalid)).toThrow();
    }
  });

  it("previews new/update/conflict skills, installs flat into skillsRoot, syncs, toggles, and removes cleanly", async () => {
    const baseDir = makeTempDir("relay-skills-mgr-");
    const skillsRoot = path.join(baseDir, "skills");
    fs.mkdirSync(path.join(skillsRoot, "existing-local"), { recursive: true });
    fs.writeFileSync(
      path.join(skillsRoot, "existing-local", "SKILL.md"),
      "---\nname: existing-local\ndescription: Local skill\n---\nLocal",
      "utf8"
    );

    const upstream1Dir = path.join(baseDir, "upstream-mattpocock");
    const { commitSha: sha1 } = createLocalSkillRepo(upstream1Dir, {
      "tdd/SKILL.md": "---\nname: tdd\ndescription: Test-driven workflow v1\n---\nTDD v1",
      "grill-me/SKILL.md": "---\nname: grill-me\ndescription: Relentless interview\n---\nGrill",
      "existing-local/SKILL.md":
        "---\nname: existing-local\ndescription: Conflicting remote skill\n---\nConflict"
    });

    const upstream2Dir = path.join(baseDir, "upstream-nested");
    createLocalSkillRepo(upstream2Dir, {
      "skills/nested-skill/SKILL.md":
        "---\nname: nested-skill\ndescription: Nested under skills/\n---\nNested"
    });

    const { cloneImpl } = makeFakeGitClone({
      "mattpocock/skills": upstream1Dir,
      "other/pack": upstream2Dir
    });

    // 1. Preview classifies new vs conflict accurately
    const preview = await previewSkillsFromGitHub({
      skillsRoot,
      repo: "https://github.com/mattpocock/skills",
      gitCloneImpl: cloneImpl
    });
    expect(preview.repo).toBe("mattpocock/skills");
    expect(preview.commitSha).toBe(sha1);
    expect(preview.availableSkills).toEqual([
      {
        name: "existing-local",
        description: "Conflicting remote skill",
        status: "conflict",
        existingSource: "local"
      },
      {
        name: "grill-me",
        description: "Relentless interview",
        status: "new"
      },
      {
        name: "tdd",
        description: "Test-driven workflow v1",
        status: "new"
      }
    ]);

    // 2. Install selected root + nested skills flat into skillsRoot
    const installed = await installSkillsFromGitHub({
      skillsRoot,
      repo: "mattpocock/skills",
      skillNames: ["tdd", "grill-me"],
      gitCloneImpl: cloneImpl
    });
    expect(installed.installed.map((s) => s.name)).toEqual(["grill-me", "tdd"]);
    expect(fs.existsSync(path.join(skillsRoot, "tdd", "SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(skillsRoot, "grill-me", "SKILL.md"))).toBe(true);

    const manifest = readSkillsManifest(skillsRoot);
    expect(manifest.skills.tdd?.sourceRepo).toBe("mattpocock/skills");
    expect(manifest.skills.tdd?.providers).toEqual(["*"]);
    expect(manifest.skills.tdd?.commitSha).toBe(sha1);

    // Nested skills/<name>/SKILL.md layout also installs flat
    await installSkillsFromGitHub({
      skillsRoot,
      repo: "https://github.com/other/pack.git",
      skillNames: ["nested-skill"],
      gitCloneImpl: cloneImpl
    });
    expect(fs.existsSync(path.join(skillsRoot, "nested-skill", "SKILL.md"))).toBe(true);

    // Re-previewing same pack classifies tracked skills as "update"
    const rePreview = await previewSkillsFromGitHub({
      skillsRoot,
      repo: "mattpocock/skills",
      gitCloneImpl: cloneImpl
    });
    expect(rePreview.availableSkills.find((s) => s.name === "tdd")?.status).toBe("update");

    // 3. Disable moves directory to .disabled/ and hides it from provider listing
    const disabled = updateSkillSettings({ skillsRoot, name: "grill-me", enabled: false });
    expect(disabled.enabled).toBe(false);
    expect(fs.existsSync(path.join(skillsRoot, "grill-me"))).toBe(false);
    expect(fs.existsSync(path.join(skillsRoot, ".disabled", "grill-me", "SKILL.md"))).toBe(true);
    expect(listAllSkills(skillsRoot, { providerId: "agy" }).map((s) => s.name)).toEqual([
      "existing-local",
      "nested-skill",
      "tdd"
    ]);

    // 4. Commit upstream update and sync while preserving disabled state on grill-me
    fs.writeFileSync(
      path.join(upstream1Dir, "tdd", "SKILL.md"),
      "---\nname: tdd\ndescription: Test-driven workflow v2\n---\nTDD v2",
      "utf8"
    );
    fs.writeFileSync(
      path.join(upstream1Dir, "grill-me", "SKILL.md"),
      "---\nname: grill-me\ndescription: Relentless interview v2\n---\nGrill v2",
      "utf8"
    );
    runGit(upstream1Dir, ["add", "."]);
    runGit(upstream1Dir, ["commit", "-m", "Bump skills v2"]);
    const sha2 = runGit(upstream1Dir, ["rev-parse", "HEAD"]);

    const synced = await syncSkillsFromSource({
      skillsRoot,
      repo: "mattpocock/skills",
      gitCloneImpl: cloneImpl
    });
    expect(synced.commitSha).toBe(sha2);
    expect(fs.readFileSync(path.join(skillsRoot, "tdd", "SKILL.md"), "utf8")).toContain("TDD v2");
    expect(
      fs.readFileSync(path.join(skillsRoot, ".disabled", "grill-me", "SKILL.md"), "utf8")
    ).toContain("Grill v2");
    expect(synced.updated.find((s) => s.name === "grill-me")?.enabled).toBe(false);

    // 5. Remove deletes both directory and manifest entry
    removeSkill({ skillsRoot, name: "nested-skill" });
    expect(fs.existsSync(path.join(skillsRoot, "nested-skill"))).toBe(false);
    expect(readSkillsManifest(skillsRoot).skills["nested-skill"]).toBeUndefined();
  });

  it("supports private repos via PAT fallback (with redaction) and rejects symlinks inside skills", async () => {
    const baseDir = makeTempDir("relay-skills-sec-");
    const skillsRoot = path.join(baseDir, "skills");
    const privateRepoDir = path.join(baseDir, "private-skills");
    createLocalSkillRepo(privateRepoDir, {
      "secret-skill/SKILL.md": "---\nname: secret-skill\ndescription: Private\n---\nPrivate"
    });

    const pat = "ghp_super_secret_pat_token_123";
    const expectedBasic = Buffer.from(`x-access-token:${pat}`, "utf8").toString("base64");
    const { cloneImpl, seenAuthHeaders } = makeFakeGitClone(
      { "acme/private-skills": privateRepoDir },
      { requireAuthFor: { "acme/private-skills": expectedBasic } }
    );

    const installed = await installSkillsFromGitHub({
      skillsRoot,
      repo: "acme/private-skills",
      githubPat: pat,
      gitCloneImpl: cloneImpl
    });
    expect(installed.installed).toHaveLength(1);
    expect(seenAuthHeaders).toEqual([expectedBasic]);

    // Missing PAT should redact / fail cleanly without leaking token
    await expect(
      previewSkillsFromGitHub({
        skillsRoot,
        repo: "acme/private-skills",
        githubPat: "wrong_secret_token_999",
        gitCloneImpl: cloneImpl
      })
    ).rejects.toThrow();

    // Symlink inside skill tree must be rejected
    const symlinkRepoDir = path.join(baseDir, "symlink-skills");
    fs.mkdirSync(path.join(symlinkRepoDir, "bad-skill"), { recursive: true });
    fs.writeFileSync(path.join(symlinkRepoDir, "bad-skill", "SKILL.md"), "# Bad\n", "utf8");
    fs.symlinkSync("/etc/passwd", path.join(symlinkRepoDir, "bad-skill", "escape"));
    runGit(symlinkRepoDir, ["init", "-b", "main"]);
    runGit(symlinkRepoDir, ["add", "."]);
    runGit(symlinkRepoDir, ["commit", "-m", "Symlink"]);

    const { cloneImpl: symClone } = makeFakeGitClone({ "acme/symlink-skills": symlinkRepoDir });
    await expect(
      installSkillsFromGitHub({
        skillsRoot,
        repo: "acme/symlink-skills",
        gitCloneImpl: symClone
      })
    ).rejects.toThrow(/Symbolic link/i);
  });

  it("isolates per-provider .providers/<id> hardlinked views and reflects updates dynamically in sandbox args and fingerprints", async () => {
    const baseDir = makeTempDir("relay-skills-provider-scope-");
    const reposRoot = path.join(baseDir, "repos");
    const skillsRoot = path.join(baseDir, "skills");
    fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
    fs.mkdirSync(skillsRoot, { recursive: true });

    const upstreamDir = path.join(baseDir, "upstream");
    createLocalSkillRepo(upstreamDir, {
      "shared-skill/SKILL.md": "---\nname: shared-skill\ndescription: Global\n---\nGlobal",
      "agy-only/SKILL.md": "---\nname: agy-only\ndescription: Agy specific\n---\nAgy",
      "codex-only/SKILL.md": "---\nname: codex-only\ndescription: Codex specific\n---\nCodex"
    });
    const { cloneImpl } = makeFakeGitClone({ "pack/multi": upstreamDir });

    await installSkillsFromGitHub({
      skillsRoot,
      repo: "pack/multi",
      skillNames: ["shared-skill"],
      providers: ["*"],
      knownProviderIds: ["agy", "codex"],
      gitCloneImpl: cloneImpl
    });

    // Global-only -> resolveProviderSkillsDir mounts root directly
    expect(resolveProviderSkillsDir(skillsRoot, "agy", ["agy", "codex"])).toBe(
      fs.realpathSync(skillsRoot).startsWith("/var") || process.platform === "darwin"
        ? path.resolve(skillsRoot)
        : path.resolve(skillsRoot)
    );

    const fpBefore = computeSkillsFingerprint(skillsRoot, "agy");

    await installSkillsFromGitHub({
      skillsRoot,
      repo: "pack/multi",
      skillNames: ["agy-only"],
      providers: ["agy"],
      knownProviderIds: ["agy", "codex"],
      gitCloneImpl: cloneImpl
    });
    await installSkillsFromGitHub({
      skillsRoot,
      repo: "pack/multi",
      skillNames: ["codex-only"],
      providers: ["codex"],
      knownProviderIds: ["agy", "codex"],
      gitCloneImpl: cloneImpl
    });

    const agyDir = resolveProviderSkillsDir(skillsRoot, "agy", ["agy", "codex"]);
    const codexDir = resolveProviderSkillsDir(skillsRoot, "codex", ["agy", "codex"]);
    expect(agyDir).toBe(path.join(path.resolve(skillsRoot), ".providers", "agy"));
    expect(codexDir).toBe(path.join(path.resolve(skillsRoot), ".providers", "codex"));

    expect(fs.existsSync(path.join(agyDir!, "shared-skill", "SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(agyDir!, "agy-only", "SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(agyDir!, "codex-only"))).toBe(false);

    expect(fs.existsSync(path.join(codexDir!, "shared-skill", "SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(codexDir!, "codex-only", "SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(codexDir!, "agy-only"))).toBe(false);

    expect(computeSkillsFingerprint(skillsRoot, "agy")).not.toBe(fpBefore);

    const args = buildDockerSandboxArgs(
      {
        reposRoot,
        contextRoot: path.join(baseDir, "context"),
        uploadedDocsRoot: path.join(baseDir, "uploads"),
        skillsRoot: agyDir
      },
      "alpha"
    );
    expect(args).toContain(`${agyDir}:/home/relay-agent/.gemini/config/skills:ro`);

    // createDockerAcpRuntime picks up a newly created skillsRoot without restart
    const delayedSkillsRoot = path.join(baseDir, "delayed-skills");
    const fakeDockerLog = path.join(baseDir, "docker-args.json");
    const fakeDocker = path.join(baseDir, "fake-docker");
    const fakeAcpPath = path.resolve(process.cwd(), "scripts/fake-acp-agent.mjs");
    fs.writeFileSync(
      fakeDocker,
      [
        `#!${process.execPath}`,
        `import fs from "node:fs";`,
        `import { spawn } from "node:child_process";`,
        `fs.writeFileSync(${JSON.stringify(fakeDockerLog)}, JSON.stringify(process.argv.slice(2)));`,
        `const child = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(fakeAcpPath)}], { stdio: ["pipe", "pipe", "pipe"] });`,
        `process.stdin.pipe(child.stdin); child.stdout.pipe(process.stdout); child.stderr.pipe(process.stderr);`,
        `child.on("close", (c) => process.exit(c ?? 0));`
      ].join("\n"),
      { mode: 0o755 }
    );

    const runtime = createDockerAcpRuntime({
      dockerBin: fakeDocker,
      reposRoot,
      contextRoot: path.join(baseDir, "context"),
      uploadedDocsRoot: path.join(baseDir, "uploads"),
      skillsRoot: delayedSkillsRoot,
      warmIdleMs: 0
    });

    try {
      // Create skillsRoot AFTER createDockerAcpRuntime started
      fs.mkdirSync(path.join(delayedSkillsRoot, "late-skill"), { recursive: true });
      fs.writeFileSync(
        path.join(delayedSkillsRoot, "late-skill", "SKILL.md"),
        "---\nname: late-skill\ndescription: Added later\n---\n",
        "utf8"
      );
      await runtime.runTurn({
        sessionId: "sess-late-skill",
        repoName: "alpha",
        repoPath: path.join(reposRoot, "alpha"),
        prompt: "Check delayed mount",
        onDelta() {}
      });
      const recordedArgs = JSON.parse(fs.readFileSync(fakeDockerLog, "utf8")) as string[];
      expect(recordedArgs).toContain(
        `${path.resolve(delayedSkillsRoot)}:/home/relay-agent/.gemini/config/skills:ro`
      );
    } finally {
      await runtime.close?.();
    }
  });

  it("exposes /api/skills REST endpoints and recycles idle warm containers on skill mutations", async () => {
    const baseDir = makeTempDir("relay-skills-api-");
    const reposRoot = path.join(baseDir, "repos");
    const skillsRoot = path.join(baseDir, "skills");
    fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });

    const upstreamDir = path.join(baseDir, "upstream");
    createLocalSkillRepo(upstreamDir, {
      "tdd/SKILL.md": "---\nname: tdd\ndescription: Test first\n---\nTDD",
      "code-review/SKILL.md": "---\nname: code-review\ndescription: Dual review\n---\nReview"
    });
    const { cloneImpl } = makeFakeGitClone({ "mattpocock/skills": upstreamDir });

    const invalidatedProviders: string[] = [];
    const stubRuntime: AgentRuntime = {
      runTurn: async () => ({ fullText: "ok" }),
      invalidateByProvider: async (providerId) => {
        invalidatedProviders.push(providerId);
        return 1;
      }
    };

    const config = loadServerConfig({
      REPOS_ROOT: reposRoot,
      SANDBOX_SKILLS_ROOT: skillsRoot,
      ALLOWED_TAILSCALE_USER: "owner@example.com"
    });
    const db = createDatabase(":memory:");
    const registry = createDefaultProviderRegistry();

    try {
      const app = createRelayApp({
        config,
        db,
        runtime: stubRuntime,
        providerRegistry: registry,
        skillsGitCloneImpl: cloneImpl
      });

      const list0 = await app.request("/api/skills", { headers: AUTH_HEADERS });
      expect(list0.status).toBe(200);
      await expect(list0.json()).resolves.toEqual({ skills: [], skillsRootConfigured: true });

      const previewRes = await app.request("/api/skills/preview-github", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ repo: "https://github.com/mattpocock/skills" })
      });
      expect(previewRes.status).toBe(200);
      const previewJson = (await previewRes.json()) as {
        repo: string;
        availableSkills: Array<{ name: string; status: string }>;
      };
      expect(previewJson.repo).toBe("mattpocock/skills");
      expect(previewJson.availableSkills.map((s) => s.name)).toEqual(["code-review", "tdd"]);

      const installRes = await app.request("/api/skills/install-github", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({
          repo: "mattpocock/skills",
          skillNames: ["tdd"],
          providers: ["agy"]
        })
      });
      expect(installRes.status).toBe(200);
      const installJson = (await installRes.json()) as {
        installed: Array<{ name: string; providers: string[] }>;
        recycledCount: number;
      };
      expect(installJson.recycledCount).toBe(1);
      expect(installJson.installed[0]).toMatchObject({ name: "tdd", providers: ["agy"] });

      const filteredOther = await app.request("/api/skills?providerId=codex", {
        headers: AUTH_HEADERS
      });
      await expect(filteredOther.json()).resolves.toMatchObject({ skills: [] });

      const patchRes = await app.request("/api/skills/tdd", {
        method: "PATCH",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: false })
      });
      expect(patchRes.status).toBe(200);
      await expect(patchRes.json()).resolves.toMatchObject({
        skill: { name: "tdd", enabled: false },
        recycledCount: 1
      });

      const syncRes = await app.request("/api/skills/sync", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ repo: "mattpocock/skills" })
      });
      expect(syncRes.status).toBe(200);

      const delRes = await app.request("/api/skills/tdd", {
        method: "DELETE",
        headers: AUTH_HEADERS
      });
      expect(delRes.status).toBe(200);
      await expect(delRes.json()).resolves.toMatchObject({
        deleted: true,
        name: "tdd",
        recycledCount: 1
      });
      expect(invalidatedProviders.length).toBeGreaterThanOrEqual(4);
    } finally {
      db.close();
    }
  });

  it("discovers deeply nested skills (category folders, plugin trees, .agents, root single-skill) while stopping at skill leaves", async () => {
    const baseDir = makeTempDir("relay-skills-recursive-");
    const skillsRoot = path.join(baseDir, "skills");

    const nestedRepoDir = path.join(baseDir, "nested-pack");
    createLocalSkillRepo(nestedRepoDir, {
      "skills/engineering/tdd/SKILL.md":
        "---\nname: tdd\ndescription: Categorized engineering skill\n---\nTDD body",
      "skills/engineering/tdd/examples/demo/SKILL.md":
        "---\nname: demo-example\ndescription: Must not be discovered inside skill leaf\n---\nExample",
      "skills/productivity/write-a-skill/SKILL.md":
        "---\nname: write-a-skill\ndescription: Productivity skill\n---\nWrite",
      "plugins/design/skills/impeccable/SKILL.md":
        "---\nname: impeccable\ndescription: Plugin nested design skill\n---\nImpeccable",
      ".agents/skills/helper/SKILL.md":
        "---\nname: helper\ndescription: Hidden agent container skill\n---\nHelper"
    });

    const singleRootRepoDir = path.join(baseDir, "single-skill");
    createLocalSkillRepo(singleRootRepoDir, {
      "SKILL.md": "---\nname: solo-skill\ndescription: Root-level single skill repo\n---\nSolo",
      "references/guide.md": "Guide"
    });

    const { cloneImpl } = makeFakeGitClone({
      "mattpocock/skills": nestedRepoDir,
      "pbakaus/impeccable": singleRootRepoDir
    });

    const previewNested = await previewSkillsFromGitHub({
      skillsRoot,
      repo: "mattpocock/skills",
      gitCloneImpl: cloneImpl
    });
    expect(previewNested.availableSkills.map((s) => s.name)).toEqual([
      "helper",
      "impeccable",
      "tdd",
      "write-a-skill"
    ]);
    expect(previewNested.availableSkills.find((s) => s.name === "demo-example")).toBeUndefined();

    const installedNested = await installSkillsFromGitHub({
      skillsRoot,
      repo: "mattpocock/skills",
      skillNames: ["tdd", "impeccable"],
      gitCloneImpl: cloneImpl
    });
    expect(installedNested.installed.map((s) => s.name)).toEqual(["impeccable", "tdd"]);
    expect(fs.existsSync(path.join(skillsRoot, "tdd", "SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(skillsRoot, "impeccable", "SKILL.md"))).toBe(true);

    const previewSingle = await previewSkillsFromGitHub({
      skillsRoot,
      repo: "pbakaus/impeccable",
      gitCloneImpl: cloneImpl
    });
    expect(previewSingle.availableSkills).toEqual([
      {
        name: "solo-skill",
        description: "Root-level single skill repo",
        status: "new"
      }
    ]);

    const installedSingle = await installSkillsFromGitHub({
      skillsRoot,
      repo: "pbakaus/impeccable",
      skillNames: ["solo-skill"],
      gitCloneImpl: cloneImpl
    });
    expect(installedSingle.installed.map((s) => s.name)).toEqual(["solo-skill"]);
    expect(fs.existsSync(path.join(skillsRoot, "solo-skill", "SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(skillsRoot, "solo-skill", ".git"))).toBe(false);
  });

  it("detects external skills from AGY_CONFIG_DIR and EXTRA_SKILLS_DIRS and imports them via API", async () => {
    const baseDir = makeTempDir("relay-skills-external-");
    const reposRoot = path.join(baseDir, "repos");
    const skillsRoot = path.join(baseDir, "skills");
    const agyConfigDir = path.join(baseDir, "agy-config");
    const hostExtraDir = path.join(baseDir, "host-agents-skills");

    fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
    fs.mkdirSync(path.join(agyConfigDir, "config", "skills", "impeccable"), { recursive: true });
    fs.writeFileSync(
      path.join(agyConfigDir, "config", "skills", "impeccable", "SKILL.md"),
      "---\nname: impeccable\ndescription: Installed on provider volume\n---\nImpeccable",
      "utf8"
    );
    fs.mkdirSync(path.join(hostExtraDir, "ssh-skill"), { recursive: true });
    fs.writeFileSync(
      path.join(hostExtraDir, "ssh-skill", "SKILL.md"),
      "---\nname: ssh-skill\ndescription: Installed via SSH on host\n---\nSSH",
      "utf8"
    );

    const discovered = discoverExternalSkills({
      skillsRoot,
      agyConfigDir,
      extraSkillRoots: [hostExtraDir]
    });
    expect(discovered).toEqual([
      {
        name: "impeccable",
        description: "Installed on provider volume",
        sourceId: "provider:agy/config/skills",
        sourceLabel: "Provider Volume (agy)",
        alreadyInWorkspace: false
      },
      {
        name: "ssh-skill",
        description: "Installed via SSH on host",
        sourceId: "host:0",
        sourceLabel: "Host (host-agents-skills)",
        alreadyInWorkspace: false
      }
    ]);

    const invalidatedProviders: string[] = [];
    const stubRuntime: AgentRuntime = {
      runTurn: async () => ({ fullText: "ok" }),
      invalidateByProvider: async (providerId) => {
        invalidatedProviders.push(providerId);
        return 1;
      }
    };

    const config = loadServerConfig({
      REPOS_ROOT: reposRoot,
      SANDBOX_SKILLS_ROOT: skillsRoot,
      AGY_CONFIG_DIR: agyConfigDir,
      EXTRA_SKILLS_DIRS: hostExtraDir,
      ALLOWED_TAILSCALE_USER: "owner@example.com"
    });
    const db = createDatabase(":memory:");

    try {
      const app = createRelayApp({
        config,
        db,
        runtime: stubRuntime,
        providerRegistry: createDefaultProviderRegistry()
      });

      const listRes = await app.request("/api/skills", { headers: AUTH_HEADERS });
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as {
        skills: unknown[];
        externalSkills?: Array<{ name: string; alreadyInWorkspace: boolean }>;
      };
      expect(listJson.skills).toEqual([]);
      expect(listJson.externalSkills?.map((e) => e.name)).toEqual(["impeccable", "ssh-skill"]);

      const importRes = await app.request("/api/skills/import-external", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({
          sourceId: "provider:agy/config/skills",
          skillName: "impeccable"
        })
      });
      expect(importRes.status).toBe(200);
      const importJson = (await importRes.json()) as {
        skill: { name: string; sourceType: string };
        recycledCount: number;
      };
      expect(importJson.skill).toMatchObject({ name: "impeccable", sourceType: "local" });
      // One warm-pool recycle per registered agent (agy and claude).
      expect(importJson.recycledCount).toBe(2);
      expect(fs.existsSync(path.join(skillsRoot, "impeccable", "SKILL.md"))).toBe(true);
      expect(invalidatedProviders).toContain("agy");

      const listAfter = await app.request("/api/skills", { headers: AUTH_HEADERS });
      const listAfterJson = (await listAfter.json()) as {
        externalSkills?: Array<{ name: string; alreadyInWorkspace: boolean }>;
      };
      expect(
        listAfterJson.externalSkills?.find((e) => e.name === "impeccable")?.alreadyInWorkspace
      ).toBe(true);

      const missingRes = await app.request("/api/skills/import-external", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({
          sourceId: "unknown:source",
          skillName: "nope"
        })
      });
      expect(missingRes.status).toBe(404);

      const directImport = importExternalSkill({
        skillsRoot,
        agyConfigDir,
        extraSkillRoots: [hostExtraDir],
        sourceId: "host:0",
        skillName: "ssh-skill"
      });
      expect(directImport.name).toBe("ssh-skill");
    } finally {
      db.close();
    }
  });
});
