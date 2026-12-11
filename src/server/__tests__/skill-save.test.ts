import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRelayAppHandle } from "../app.js";
import { installBuiltinSkills } from "../builtinSkills.js";
import { loadSandboxConfig, type ServerConfig } from "../config.js";
import { createDatabase } from "../db.js";
import { isReadOnlyRelayCtlCommand } from "../pathGuard.js";
import { createSecretRedactor } from "../redactor.js";
import {
  createBrokerIdentity,
  createRelayBroker,
  startBrokerSocketServer,
  type BrokerPromptDecision
} from "../relayBroker.js";
import {
  listAllSkills,
  previewLocalSkillSave,
  readSkillsManifest,
  saveLocalSkill,
  SkillsManagerError
} from "../skillsManager.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const skillMd = (name: string, body = "1. Pull latest master.\n") =>
  `---\nname: ${name}\ndescription: Use when the user asks to fix something.\n---\n\n# Fix flow\n\n${body}`;

describe("saving a global skill (skills manager)", () => {
  it("installs a new skill for every provider as a local skill, and previews it as a diff", () => {
    const root = tempDir("relay-skills-");
    const files = [
      { path: "SKILL.md", content: skillMd("fix-flow") },
      { path: "scripts/check.sh", content: "pnpm test\n" }
    ];
    const preview = previewLocalSkillSave({ skillsRoot: root, name: "fix-flow", files });
    expect(preview).toMatchObject({ name: "fix-flow", replaces: false, files: ["SKILL.md", "scripts/check.sh"] });
    expect(preview.unifiedDiff).toContain("+1. Pull latest master.");

    const saved = saveLocalSkill({ skillsRoot: root, name: "fix-flow", files });
    expect(saved).toMatchObject({ name: "fix-flow", sourceType: "local", enabled: true, providers: ["*"] });
    expect(fs.readFileSync(path.join(root, "fix-flow", "scripts", "check.sh"), "utf8")).toBe("pnpm test\n");
    expect(readSkillsManifest(root).skills["fix-flow"]?.sourceType).toBe("local");
  });

  it("replaces an earlier saved version and shows what changed", () => {
    const root = tempDir("relay-skills-");
    saveLocalSkill({
      skillsRoot: root,
      name: "fix-flow",
      files: [
        { path: "SKILL.md", content: skillMd("fix-flow") },
        { path: "old.md", content: "x" }
      ]
    });
    const installedAt = readSkillsManifest(root).skills["fix-flow"]!.installedAt;
    const files = [{ path: "SKILL.md", content: skillMd("fix-flow", "1. Pull latest master.\n2. Use a worktree.\n") }];
    const preview = previewLocalSkillSave({ skillsRoot: root, name: "fix-flow", files });
    expect(preview.replaces).toBe(true);
    expect(preview.unifiedDiff).toContain("+2. Use a worktree.");
    expect(preview.unifiedDiff).not.toContain("+1. Pull latest master.");

    saveLocalSkill({ skillsRoot: root, name: "fix-flow", files });
    expect(fs.existsSync(path.join(root, "fix-flow", "old.md"))).toBe(false);
    expect(readSkillsManifest(root).skills["fix-flow"]!.installedAt).toBe(installedAt);
  });

  it("refuses bad names, paths and frontmatter", () => {
    const root = tempDir("relay-skills-");
    const attempt = (name: string, files: unknown[]) => () =>
      previewLocalSkillSave({ skillsRoot: root, name, files });
    const ok = { path: "SKILL.md", content: skillMd("fix-flow") };
    expect(attempt("Fix Flow", [ok])).toThrow(SkillsManagerError);
    expect(attempt("other-name", [ok])).toThrow(/name: other-name/);
    expect(attempt("fix-flow", [{ path: "README.md", content: "x" }])).toThrow(/SKILL\.md/);
    expect(attempt("fix-flow", [{ path: "SKILL.md", content: "---\nname: fix-flow\n---\nNo description" }])).toThrow(
      /description/
    );
    for (const bad of ["../x.md", "/etc/passwd", ".env", "scripts/.hidden", "a//b", "a\\b"]) {
      expect(attempt("fix-flow", [ok, { path: bad, content: "x" }]), bad).toThrow(/Invalid skill file path/);
    }
    expect(attempt("fix-flow", [ok, { path: "big.md", content: "x".repeat(600 * 1024) }])).toThrow(/at most/);
  });

  it("never replaces a skill installed from GitHub or shipped with the relay", () => {
    const root = tempDir("relay-skills-");
    installBuiltinSkills(root);
    expect(() =>
      previewLocalSkillSave({ skillsRoot: root, name: "learn", files: [{ path: "SKILL.md", content: skillMd("learn") }] })
    ).toThrow(/already installed/);

    fs.mkdirSync(path.join(root, "tdd"));
    fs.writeFileSync(path.join(root, "tdd", "SKILL.md"), skillMd("tdd"));
    fs.writeFileSync(
      path.join(root, ".relay-skills.json"),
      JSON.stringify({
        skills: {
          tdd: {
            name: "tdd",
            sourceType: "github",
            sourceRepo: "mattpocock/skills",
            installedAt: "2026-12-01T00:00:00Z",
            updatedAt: "2026-12-01T00:00:00Z",
            enabled: true,
            providers: ["*"]
          }
        }
      })
    );
    expect(() =>
      saveLocalSkill({ skillsRoot: root, name: "tdd", files: [{ path: "SKILL.md", content: skillMd("tdd") }] })
    ).toThrow(/mattpocock\/skills/);
    expect(fs.readFileSync(path.join(root, "tdd", "SKILL.md"), "utf8")).toBe(skillMd("tdd"));
  });
});

function makeBroker(options: { decision: BrokerPromptDecision; autonomy?: "ask" | "full" }) {
  const root = tempDir("relay-skills-");
  const db = createDatabase(":memory:");
  const session = db.createSession({ repoName: "alpha", title: "Learn" });
  if (options.autonomy) {
    db.setSessionAutonomy(session.id, options.autonomy);
  }
  const identity = createBrokerIdentity("skill-save-secret");
  const promptAction = vi.fn<(input: { action: string; summary: string }) => Promise<BrokerPromptDecision>>(
    async () => options.decision
  );
  const broker = createRelayBroker({
    identity,
    db,
    redactor: createSecretRedactor({ secretValues: ["ghp_supersecretvalue123"] }),
    promptAction,
    skills: {
      preview: ({ name, files }) => previewLocalSkillSave({ skillsRoot: root, name, files }),
      save: async ({ name, files }) => ({
        name: saveLocalSkill({ skillsRoot: root, name, files }).name,
        recycledCount: 0
      })
    }
  });
  const save = (body: unknown) =>
    broker.handle({
      method: "POST",
      url: "/broker/skills/save",
      authorization: `Bearer ${identity.bearerFor(session.id)}`,
      body: JSON.stringify(body)
    });
  return { root, db, broker, identity, session, promptAction, save };
}

describe("POST /broker/skills/save", () => {
  it("asks the user with the skill's text, even at full autonomy, then saves it", async () => {
    const { root, db, promptAction, save } = makeBroker({ decision: "approve", autonomy: "full" });
    try {
      const res = await save({ name: "fix-flow", files: [{ path: "SKILL.md", content: skillMd("fix-flow") }] });
      expect(res.status).toBe(201);
      expect(res.body).toEqual({ name: "fix-flow", recycledCount: 0 });
      expect(promptAction).toHaveBeenCalledTimes(1);
      expect(promptAction.mock.calls[0]![0]).toMatchObject({
        action: "skill_save",
        summary: 'Save global skill "fix-flow" for all agents and repos',
        preview: { relativePath: "skills/fix-flow/SKILL.md", files: ["SKILL.md"] }
      });
      expect(listAllSkills(root).map((s) => s.name)).toContain("fix-flow");
    } finally {
      db.close();
    }
  });

  it("saves nothing when the user declines", async () => {
    const { root, db, save } = makeBroker({ decision: "deny" });
    try {
      const res = await save({ name: "fix-flow", files: [{ path: "SKILL.md", content: skillMd("fix-flow") }] });
      expect(res.status).toBe(403);
      expect(fs.existsSync(path.join(root, "fix-flow"))).toBe(false);
    } finally {
      db.close();
    }
  });

  it("refuses a skill carrying a relay secret or an invalid skill without asking", async () => {
    const { db, promptAction, save } = makeBroker({ decision: "approve" });
    try {
      const withSecret = await save({
        name: "fix-flow",
        files: [{ path: "SKILL.md", content: skillMd("fix-flow", "export GH_TOKEN=ghp_supersecretvalue123\n") }]
      });
      expect(withSecret.status).toBe(422);
      const badName = await save({ name: "fix-flow", files: [{ path: "SKILL.md", content: skillMd("other") }] });
      expect(badName.status).toBe(400);
      expect(promptAction).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  it("works end to end from relay-ctl skill save <folder>", async () => {
    const { root, db, broker, identity, session } = makeBroker({ decision: "approve" });
    const dir = tempDir("relay-ctl-skill-");
    const socketPath = path.join(dir, "broker.sock");
    const skillDir = path.join(dir, "fix-flow");
    fs.mkdirSync(path.join(skillDir, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), skillMd("fix-flow"));
    fs.writeFileSync(path.join(skillDir, "scripts", "check.sh"), "pnpm test\n");
    fs.writeFileSync(path.join(skillDir, ".DS_Store"), "junk");
    const server = await startBrokerSocketServer(socketPath, broker);
    try {
      const result = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
        const child = spawn(process.execPath, [path.resolve("docker/relay-ctl.mjs"), "skill", "save", skillDir], {
          env: {
            ...process.env,
            RELAY_BROKER_SOCKET: socketPath,
            RELAY_BROKER_TOKEN: identity.bearerFor(session.id)
          },
          stdio: ["ignore", "pipe", "pipe"]
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
        child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
        child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
      });
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('Saved global skill "fix-flow"');
      expect(fs.readFileSync(path.join(root, "fix-flow", "scripts", "check.sh"), "utf8")).toBe("pnpm test\n");
      expect(fs.existsSync(path.join(root, "fix-flow", ".DS_Store"))).toBe(false);
    } finally {
      await server.close();
      db.close();
    }
  });
});

describe("path guard: relay-ctl skill save", () => {
  it("doesn't ask twice: the relay itself asks before saving", () => {
    expect(isReadOnlyRelayCtlCommand("relay-ctl skill save /workspace/outputs/.scratch/skills/fix-flow")).toBe(true);
    expect(isReadOnlyRelayCtlCommand("relay-ctl skill save ./fix-flow --name fix-flow --json")).toBe(true);
    expect(isReadOnlyRelayCtlCommand("relay-ctl skill save ../x")).toBe(false);
    expect(isReadOnlyRelayCtlCommand("relay-ctl skill save x && rm -rf /")).toBe(false);
    expect(isReadOnlyRelayCtlCommand("relay-ctl skill save $(id)")).toBe(false);
  });
});

describe("skill save in the app", () => {
  it("shows a tier 2 card with the skill text that full autonomy never approves, then installs on approve", async () => {
    const root = tempDir("relay-skill-app-");
    const reposRoot = path.join(root, "repos");
    const skillsRoot = path.join(root, "skills");
    fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
    fs.mkdirSync(skillsRoot);
    const config: ServerConfig = {
      host: "127.0.0.1",
      port: 8787,
      dbPath: ":memory:",
      reposRoot,
      auth: { allowedTailscaleUser: "owner@example.com", isProduction: false, devAuthBypass: false, devAuthUser: "dev@local" },
      runtimeMode: "fake-acp",
      sandbox: { ...loadSandboxConfig({}), contextRoot: tempDir("relay-skill-ctx-"), skillsRoot },
      broker: { socketPath: path.join(root, "broker.sock"), secret: "skill-app-secret", adminRepos: [] }
    };
    const db = createDatabase(":memory:");
    const handle = createRelayAppHandle({ config, db });
    const headers = { "Tailscale-User-Login": "owner@example.com", "Content-Type": "application/json" };
    try {
      const session = db.createSession({ repoName: "alpha", title: "Learn" });
      const pending = handle.relayBroker!.handle({
        method: "POST",
        url: "/broker/skills/save",
        authorization: `Bearer ${createBrokerIdentity("skill-app-secret").bearerFor(session.id)}`,
        body: JSON.stringify({ name: "fix-flow", files: [{ path: "SKILL.md", content: skillMd("fix-flow") }] })
      });
      let approvalId = "";
      await vi.waitFor(() => {
        const approval = db.listPendingApprovals(session.id)[0];
        expect(approval).toBeDefined();
        expect(approval!.tier).toBe(2);
        expect(approval!.detail).toMatchObject({
          kind: "relay_skill_save",
          targetPaths: ["skills/fix-flow/SKILL.md"],
          noteProposal: { relativePath: "skills/fix-flow/SKILL.md" }
        });
        expect(String((approval!.detail.noteProposal as { unifiedDiff: string }).unifiedDiff)).toContain(
          "+1. Pull latest master."
        );
        approvalId = approval!.id;
      });

      const patch = await handle.app.request(`/api/sessions/${session.id}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ autonomy: "full" })
      });
      expect(patch.status).toBe(200);
      expect(db.listPendingApprovals(session.id).map((a) => a.id)).toEqual([approvalId]);

      const approve = await handle.app.request(`/api/sessions/${session.id}/approvals/${approvalId}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ decision: "approve" })
      });
      expect(approve.status).toBe(200);
      const res = await pending;
      expect(res.status).toBe(201);
      expect(fs.readFileSync(path.join(skillsRoot, "fix-flow", "SKILL.md"), "utf8")).toBe(skillMd("fix-flow"));
    } finally {
      handle.dispose();
      db.close();
    }
  });
});
