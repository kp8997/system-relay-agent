import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertPathWithinScope,
  classifyPermissionRequest,
  mapWorkspacePathToHost,
  parseMutatingRelayCtlAction,
  PathGuardError,
  resolveDeepestRealPath,
  stripDataHeredocs,
  type SessionPathScope
} from "../pathGuard.js";
import type { WorkspaceRoots } from "../resources.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createWorkspaceFixtures(): {
  baseDir: string;
  roots: WorkspaceRoots;
  outsideDir: string;
} {
  const baseDir = makeTempDir("relay-path-guard-");
  const reposRoot = path.join(baseDir, "repos");
  const contextRoot = path.join(baseDir, "context");
  const uploadedDocsRoot = path.join(baseDir, "uploaded_documents");
  const outsideDir = path.join(baseDir, "outside_secret");

  fs.mkdirSync(path.join(reposRoot, "app-a", ".git"), { recursive: true });
  fs.mkdirSync(path.join(reposRoot, "app-a", "src"), { recursive: true });
  fs.writeFileSync(path.join(reposRoot, "app-a", "README.md"), "# app-a\n");
  fs.writeFileSync(path.join(reposRoot, "app-a", ".env"), "SECRET=123\n");

  fs.mkdirSync(path.join(reposRoot, "app-b", ".git"), { recursive: true });
  fs.writeFileSync(path.join(reposRoot, "app-b", "secret.txt"), "sibling\n");

  fs.mkdirSync(path.join(contextRoot, "team-a", "patterns"), { recursive: true });
  fs.writeFileSync(path.join(contextRoot, "team-a", "patterns", "guide.md"), "guide\n");
  fs.writeFileSync(path.join(contextRoot, "team-a", ".env.local"), "CTX_SECRET=1\n");

  fs.mkdirSync(path.join(contextRoot, "team-b"), { recursive: true });
  fs.writeFileSync(path.join(contextRoot, "team-b", "private.md"), "private\n");

  fs.mkdirSync(path.join(uploadedDocsRoot, "specs"), { recursive: true });
  fs.writeFileSync(path.join(uploadedDocsRoot, "specs", "arch.md"), "arch\n");
  fs.writeFileSync(path.join(uploadedDocsRoot, "specs", "other.md"), "other\n");

  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, "host-secret.txt"), "host\n");

  return {
    baseDir,
    roots: { reposRoot, contextRoot, uploadedDocsRoot },
    outsideDir
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Layer 2 canonical realpath Path Guard", () => {
  it("resolves existing and non-existent leaf paths while rejecting symlinks that escape", () => {
    const { roots, outsideDir } = createWorkspaceFixtures();
    const repoA = path.join(roots.reposRoot, "app-a");

    const newNestedFile = path.join(repoA, "src", "future-dir", "new-file.ts");
    const resolvedNew = resolveDeepestRealPath(newNestedFile);
    expect(resolvedNew).toBe(path.join(fs.realpathSync(repoA), "src", "future-dir", "new-file.ts"));

    const symlinkDir = path.join(repoA, "escape-link");
    fs.symlinkSync(outsideDir, symlinkDir);
    const scope: SessionPathScope = { roots, repoName: "app-a", attachedResources: [] };

    expect(() =>
      assertPathWithinScope(path.join(symlinkDir, "host-secret.txt"), "read", scope)
    ).toThrow(PathGuardError);
    expect(() =>
      assertPathWithinScope(path.join(symlinkDir, "new-nested", "file.txt"), "write", scope)
    ).toThrow(PathGuardError);

    const danglingLink = path.join(repoA, "dangling-link");
    fs.symlinkSync(path.join(outsideDir, "nonexistent-target"), danglingLink);
    expect(() => resolveDeepestRealPath(path.join(danglingLink, "child.txt"))).toThrow(
      PathGuardError
    );
  });

  it("maps container workspace paths and relative paths cleanly while rejecting unknown zones", () => {
    const { roots } = createWorkspaceFixtures();
    const scope: SessionPathScope = {
      roots,
      repoName: "app-a",
      attachedResources: [{ zone: "context", path: "team-a/patterns" }]
    };

    expect(mapWorkspacePathToHost("/workspace/repos/app-a/src/index.ts", scope)).toBe(
      path.resolve(roots.reposRoot, "app-a", "src", "index.ts")
    );
    expect(mapWorkspacePathToHost("/workspace/context/team-a/patterns/guide.md", scope)).toBe(
      path.resolve(roots.contextRoot, "team-a", "patterns", "guide.md")
    );
    expect(mapWorkspacePathToHost("file:///workspace/uploaded_documents/specs/arch.md", scope)).toBe(
      path.resolve(roots.uploadedDocsRoot, "specs", "arch.md")
    );
    expect(mapWorkspacePathToHost("src/index.ts", scope)).toBe(
      path.resolve(roots.reposRoot, "app-a", "src", "index.ts")
    );

    expect(() => mapWorkspacePathToHost("/workspace/unknown/file.txt", scope)).toThrow(
      PathGuardError
    );
    expect(() => mapWorkspacePathToHost("../app-b/secret.txt", scope)).toThrow(PathGuardError);
    expect(() => mapWorkspacePathToHost("/workspace/repos/app-a/../app-b/secret.txt", scope)).toThrow(
      PathGuardError
    );
  });

  it("enforces active-repo writes and attached-only reads including nested inner subfolders and single files", () => {
    const { roots } = createWorkspaceFixtures();
    const scope: SessionPathScope = {
      roots,
      repoName: "app-a",
      attachedResources: [
        { zone: "context", path: "team-a/patterns", kind: "directory" },
        { zone: "uploaded_documents", path: "specs/arch.md", kind: "file" }
      ]
    };

    // Allowed reads
    expect(assertPathWithinScope("README.md", "read", scope)).toBe(
      fs.realpathSync(path.join(roots.reposRoot, "app-a", "README.md"))
    );
    expect(
      assertPathWithinScope("/workspace/context/team-a/patterns/guide.md", "read", scope)
    ).toBe(fs.realpathSync(path.join(roots.contextRoot, "team-a", "patterns", "guide.md")));
    expect(
      assertPathWithinScope("/workspace/uploaded_documents/specs/arch.md", "read", scope)
    ).toBe(fs.realpathSync(path.join(roots.uploadedDocsRoot, "specs", "arch.md")));

    // Denied reads: sibling repo, unattached context folders, sibling file next to attached file, dotfiles
    expect(() =>
      assertPathWithinScope("/workspace/repos/app-b/secret.txt", "read", scope)
    ).toThrow(PathGuardError);
    expect(() =>
      assertPathWithinScope("/workspace/context/team-b/private.md", "read", scope)
    ).toThrow(PathGuardError);
    expect(() =>
      assertPathWithinScope("/workspace/uploaded_documents/specs/other.md", "read", scope)
    ).toThrow(PathGuardError);
    expect(() => assertPathWithinScope(".env", "read", scope)).toThrow(PathGuardError);
    expect(() => assertPathWithinScope(".git/HEAD", "read", scope)).toThrow(PathGuardError);
    expect(() =>
      assertPathWithinScope("/workspace/context/team-a/.env.local", "read", scope)
    ).toThrow(PathGuardError);

    // Allowed writes strictly inside active repo
    expect(assertPathWithinScope("src/new-feature/index.ts", "write", scope)).toBe(
      path.join(fs.realpathSync(path.join(roots.reposRoot, "app-a")), "src", "new-feature", "index.ts")
    );

    // Denied writes: sibling repo, attached context/docs, dotfile secrets
    expect(() =>
      assertPathWithinScope("/workspace/repos/app-b/hack.ts", "write", scope)
    ).toThrow(PathGuardError);
    expect(() =>
      assertPathWithinScope("/workspace/context/team-a/patterns/guide.md", "write", scope)
    ).toThrow(PathGuardError);
    expect(() =>
      assertPathWithinScope("/workspace/uploaded_documents/specs/arch.md", "write", scope)
    ).toThrow(PathGuardError);
    expect(() => assertPathWithinScope(".git/hooks/pre-commit", "write", scope)).toThrow(
      PathGuardError
    );
    expect(() => assertPathWithinScope(".env", "write", scope)).toThrow(PathGuardError);
  });

  it("denies all writes in context-only sessions (repoName = null) and permits attached reads", () => {
    const { roots } = createWorkspaceFixtures();
    const readOnlyScope: SessionPathScope = {
      roots,
      repoName: null,
      attachedResources: [{ zone: "context", path: "team-a/patterns", kind: "directory" }]
    };

    expect(assertPathWithinScope("guide.md", "read", readOnlyScope)).toBe(
      fs.realpathSync(path.join(roots.contextRoot, "team-a", "patterns", "guide.md"))
    );
    expect(() => assertPathWithinScope("guide.md", "write", readOnlyScope)).toThrow(PathGuardError);
    expect(() =>
      assertPathWithinScope("/workspace/repos/app-a/src/new.ts", "read", readOnlyScope)
    ).toThrow(PathGuardError);
  });

  it("classifies ACP permission requests with Path Guard running first before Tier 0/1/2 policy", () => {
    const { roots } = createWorkspaceFixtures();
    const scope: SessionPathScope = {
      roots,
      repoName: "app-a",
      attachedResources: [{ zone: "context", path: "team-a/patterns", kind: "directory" }]
    };

    // Escapes auto-deny before tier prompting
    const escapeRead = classifyPermissionRequest(
      {
        toolCall: {
          toolName: "read_file",
          kind: "read",
          locations: [{ path: "../app-b/secret.txt" }]
        }
      },
      scope
    );
    expect(escapeRead.action).toBe("auto_deny");

    const unattachedRead = classifyPermissionRequest(
      {
        toolCall: {
          toolName: "read_file",
          kind: "read",
          rawInput: { path: "/workspace/context/team-b/private.md" }
        }
      },
      scope
    );
    expect(unattachedRead.action).toBe("auto_deny");

    const writeContextAttempt = classifyPermissionRequest(
      {
        toolCall: {
          toolName: "write_file",
          kind: "edit",
          locations: [{ path: "/workspace/context/team-a/patterns/guide.md" }]
        }
      },
      scope
    );
    expect(writeContextAttempt.action).toBe("auto_deny");

    // Tier 0 auto-allow inside scope
    const validRead = classifyPermissionRequest(
      {
        toolCall: {
          toolName: "read_file",
          kind: "read",
          locations: [{ path: "/workspace/context/team-a/patterns/guide.md" }]
        }
      },
      scope
    );
    expect(validRead.action).toBe("allow");
    expect(validRead.tier).toBe(0);

    const gitStatus = classifyPermissionRequest(
      {
        toolCall: {
          toolName: "run_command",
          kind: "execute",
          rawInput: { command: "git status --short" }
        }
      },
      scope
    );
    expect(gitStatus.action).toBe("allow");
    expect(gitStatus.tier).toBe(0);

    // Tier 1 edits and test commands prompt
    const repoEdit = classifyPermissionRequest(
      {
        toolCall: {
          toolName: "edit_file",
          kind: "edit",
          locations: [{ path: "src/index.ts" }]
        }
      },
      scope
    );
    expect(repoEdit.action).toBe("prompt");
    expect(repoEdit.tier).toBe(1);

    const testCmd = classifyPermissionRequest(
      {
        toolCall: {
          toolName: "run_command",
          kind: "execute",
          rawInput: { command: "pnpm test" }
        }
      },
      scope
    );
    expect(testCmd.action).toBe("prompt");
    expect(testCmd.tier).toBe(1);

    // Tier 2 deletes, git commit/push, installs always prompt tier 2
    for (const command of [
      "rm src/old.ts",
      'git commit -m "feat"',
      "git push origin main",
      "pnpm install zod",
      "gh pr create --fill"
    ]) {
      const result = classifyPermissionRequest(
        {
          toolCall: {
            toolName: "run_command",
            kind: "execute",
            rawInput: { command }
          }
        },
        scope
      );
      expect(result.action).toBe("prompt");
      expect(result.tier).toBe(2);
    }

    const deleteTool = classifyPermissionRequest(
      {
        toolCall: {
          toolName: "delete_file",
          kind: "delete",
          locations: [{ path: "src/old.ts" }]
        }
      },
      scope
    );
    expect(deleteTool.action).toBe("prompt");
    expect(deleteTool.tier).toBe(2);

    // Mutating shell command in context-only session is auto-denied
    const contextScope: SessionPathScope = {
      roots,
      repoName: null,
      attachedResources: [{ zone: "context", path: "team-a/patterns", kind: "directory" }]
    };
    const contextMutateCmd = classifyPermissionRequest(
      {
        toolCall: {
          toolName: "run_command",
          kind: "execute",
          rawInput: { command: "touch evil.txt" }
        }
      },
      contextScope
    );
    expect(contextMutateCmd.action).toBe("auto_deny");
  });
});

// Plan 26 follow-up: the guard refused any command containing "../", including a test file's
// `import("../providers/x.js")` written through a heredoc. It now resolves where paths lead.
describe("verification captures under .relay/verify-output/", () => {
  function setup() {
    const { roots } = createWorkspaceFixtures();
    const repo = path.join(roots.reposRoot, "app-a");
    fs.mkdirSync(path.join(repo, ".relay"), { recursive: true });
    const scope: SessionPathScope = { roots, repoName: "app-a", attachedResources: [] };
    return { repo: fs.realpathSync(repo), scope };
  }

  it("allows writing captures, the manifest and runner scripts", () => {
    const { repo, scope } = setup();
    expect(
      assertPathWithinScope("/workspace/repos/app-a/.relay/verify-output/rec.mjs", "write", scope)
    ).toBe(path.join(repo, ".relay", "verify-output", "rec.mjs"));
    expect(assertPathWithinScope(".relay/verify-output/manifest.json", "write", scope)).toBe(
      path.join(repo, ".relay", "verify-output", "manifest.json")
    );

    const writeScript = classifyPermissionRequest(
      { toolCall: { kind: "edit", title: "Write", rawInput: { file_path: "/workspace/repos/app-a/.relay/verify-output/rec.mjs" } } },
      scope
    );
    expect(writeScript.action).toBe("prompt");

    const mkdir = classifyPermissionRequest(
      { toolCall: { kind: "execute", rawInput: { command: "mkdir -p /workspace/repos/app-a/.relay/verify-output && node /workspace/repos/app-a/.relay/verify-output/rec.mjs" } } },
      scope
    );
    expect(mkdir.action).toBe("prompt");
  });

  it("keeps the rest of .relay/ and nested hidden paths blocked", () => {
    const { scope } = setup();
    for (const target of [
      ".relay",
      ".relay/services.json",
      ".relay/sandbox.Dockerfile",
      ".relay/verify-outputx/a.png",
      ".relay/verify-output/.env",
      ".relay/verify-output/x/.git/config"
    ]) {
      expect(() => assertPathWithinScope(target, "write", scope)).toThrow(PathGuardError);
    }
  });
});

describe("agent skills and rules under .agents/ and .claude/skills/", () => {
  function setup() {
    const { roots } = createWorkspaceFixtures();
    const repo = path.join(roots.reposRoot, "app-a");
    fs.mkdirSync(path.join(repo, ".worktrees", "feat"), { recursive: true });
    const scope: SessionPathScope = { roots, repoName: "app-a", attachedResources: [] };
    return { repo: fs.realpathSync(repo), scope };
  }

  it("lets agents read and save skills and rules, in the checkout and in a worktree", () => {
    const { repo, scope } = setup();
    expect(
      assertPathWithinScope("/workspace/repos/app-a/.agents/skills/fix-flow/SKILL.md", "write", scope)
    ).toBe(path.join(repo, ".agents", "skills", "fix-flow", "SKILL.md"));
    for (const file of [
      ".agents/skills/fix-flow/SKILL.md",
      ".agents/skills/fix-flow/scripts/run.sh",
      ".agents/rules/workflow.md",
      ".agent/skills/x/SKILL.md",
      ".claude/skills/x/SKILL.md",
      ".worktrees/feat/.agents/skills/fix-flow/SKILL.md"
    ]) {
      expect(() => assertPathWithinScope(file, "write", scope), file).not.toThrow();
      const write = classifyPermissionRequest(
        { toolCall: { kind: "edit", title: "Write", rawInput: { file_path: `/workspace/repos/app-a/${file}` } } },
        scope
      );
      expect(write.action, file).toBe("prompt");
      const read = classifyPermissionRequest(
        { toolCall: { kind: "read", title: "Read", rawInput: { file_path: `/workspace/repos/app-a/${file}` } } },
        scope
      );
      expect(read.action, file).toBe("allow");
    }
    const mkdir = classifyPermissionRequest(
      { toolCall: { kind: "execute", rawInput: { CommandLine: "mkdir -p /workspace/repos/app-a/.agents/skills/fix-flow" } } },
      scope
    );
    expect(mkdir.action).toBe("prompt");
  });

  it("keeps agent settings, MCP config and nested hidden paths blocked", () => {
    const { scope } = setup();
    for (const file of [
      ".agents/mcp_config.json",
      ".agents/settings.json",
      ".agents/skillsx/a.md",
      ".agents/skills/x/.env",
      ".agents/rules/.git/config",
      ".claude/settings.json",
      ".claude/hooks/pre.sh",
      ".gemini/skills/x/SKILL.md",
      ".worktrees/.hidden/.agents/skills/x/SKILL.md"
    ]) {
      expect(() => assertPathWithinScope(file, "write", scope), file).toThrow(PathGuardError);
      expect(() => assertPathWithinScope(file, "read", scope), file).toThrow(PathGuardError);
    }
  });

  it("doesn't let read-only sessions write skills", () => {
    const { roots } = createWorkspaceFixtures();
    const scope: SessionPathScope = { roots, repoName: null, attachedResources: [] };
    expect(() => assertPathWithinScope("/workspace/repos/app-a/.agents/skills/x/SKILL.md", "write", scope)).toThrow(
      PathGuardError
    );
  });
});

describe("agent worktrees under .worktrees/", () => {
  function setup() {
    const { roots } = createWorkspaceFixtures();
    const repo = path.join(roots.reposRoot, "app-a");
    fs.mkdirSync(path.join(repo, ".worktrees", "feat", "src"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".worktrees", "feat", ".git"), "gitdir: ../../.git/worktrees/feat\n");
    fs.mkdirSync(path.join(roots.contextRoot, "team-a", ".worktrees", "x"), { recursive: true });
    const scope: SessionPathScope = {
      roots,
      repoName: "app-a",
      attachedResources: [{ zone: "context", path: "team-a", kind: "directory" }]
    };
    return { roots, repo: fs.realpathSync(repo), scope };
  }

  it("allows reading and writing a worktree's files in the active repo", () => {
    const { repo, scope } = setup();
    expect(assertPathWithinScope(".worktrees/feat/src/app.ts", "write", scope)).toBe(
      path.join(repo, ".worktrees", "feat", "src", "app.ts")
    );
    expect(assertPathWithinScope("/workspace/repos/app-a/.worktrees/new/README.md", "write", scope)).toBe(
      path.join(repo, ".worktrees", "new", "README.md")
    );
    expect(assertPathWithinScope(".worktrees/feat/src", "read", scope)).toBe(
      path.join(repo, ".worktrees", "feat", "src")
    );
  });

  it("lets `git worktree add .worktrees/<name>` through as a write", () => {
    const { scope } = setup();
    const classification = classifyPermissionRequest(
      { toolCall: { kind: "execute", rawInput: { command: "git worktree add .worktrees/feat2 -b feat2 master" } } },
      scope
    );
    expect(classification.action).not.toBe("auto_deny");
  });

  it("keeps hidden paths inside a worktree blocked", () => {
    const { scope } = setup();
    for (const target of [".worktrees/feat/.git", ".worktrees/feat/.env", ".worktrees/feat/.claude/settings.json", ".worktrees/.hidden/x"]) {
      expect(() => assertPathWithinScope(target, "write", scope)).toThrow(PathGuardError);
    }
    expect(() => assertPathWithinScope(".worktrees/feat/.env", "read", scope)).toThrow(PathGuardError);
  });

  it("keeps other hidden repo paths blocked, with a message that says why", () => {
    const { scope } = setup();
    expect(() => assertPathWithinScope(".claude/worktrees/x/a.ts", "write", scope)).toThrow(
      /hidden paths are not permitted/
    );
    expect(() => assertPathWithinScope("/workspace/repos/app-b/a.ts", "write", scope)).toThrow(
      /escapes active repository/
    );
  });

  it("keeps .worktrees in attached folders read-only and its secrets unreadable", () => {
    const { scope } = setup();
    // Reading a non-secret hidden folder in a read-only mount is fine (plan: secrets list).
    expect(() => assertPathWithinScope("/workspace/context/team-a/.worktrees/x", "read", scope)).not.toThrow();
    expect(() => assertPathWithinScope("/workspace/context/team-a/.worktrees/x/a.ts", "write", scope)).toThrow(
      PathGuardError
    );
    expect(() => assertPathWithinScope("/workspace/context/team-a/.worktrees/x/.git", "read", scope)).toThrow(
      PathGuardError
    );
  });

  it("does not follow a symlink out of a worktree into a hidden path", () => {
    const { repo, scope } = setup();
    fs.mkdirSync(path.join(repo, ".claude"), { recursive: true });
    fs.symlinkSync(path.join(repo, ".claude"), path.join(repo, ".worktrees", "feat", "cfg"));
    expect(() => assertPathWithinScope(".worktrees/feat/cfg/settings.json", "write", scope)).toThrow(
      PathGuardError
    );
  });
});

describe("reading the notes library in a read-only session", () => {
  const setup = () => {
    const { roots } = createWorkspaceFixtures();
    fs.mkdirSync(path.join(roots.uploadedDocsRoot, "notes"), { recursive: true });
    fs.writeFileSync(path.join(roots.uploadedDocsRoot, "notes", "cv.md"), "# CV\n");
    const scope: SessionPathScope = {
      roots,
      repoName: null,
      attachedResources: [{ zone: "uploaded_documents", path: "notes", kind: "directory" }]
    };
    return { scope };
  };
  const shell = (command: string, title: string, scope: SessionPathScope) =>
    classifyPermissionRequest(
      { toolCall: { title, kind: "execute", rawInput: { command } } },
      scope
    );

  it("lets the agent list and read notes even when the title names the notes folder", () => {
    const { scope } = setup();
    const ls = shell("ls -la /workspace/uploaded_documents/notes", "ls -la /workspace/uploaded_documents/notes", scope);
    expect(ls.action).not.toBe("auto_deny");
    expect(ls.accessMode).toBe("read");
    const cat = shell("cat /workspace/uploaded_documents/notes/cv.md", "Read uploaded_documents/notes/cv.md", scope);
    expect(cat.action).not.toBe("auto_deny");
  });

  it("reads Antigravity's CommandLine: a find over notes is a read, a write is still blocked", () => {
    const { scope } = setup();
    // Antigravity's run_command: the command is rawInput.CommandLine and the title is the command.
    const agy = (commandLine: string) =>
      classifyPermissionRequest(
        {
          toolCall: {
            toolName: "run_command",
            kind: "execute",
            title: commandLine,
            rawInput: { CommandLine: commandLine, Cwd: "/workspace", WaitMsBeforeAsync: 5000 }
          }
        },
        scope
      );
    const find = agy("find /workspace/uploaded_documents/notes -maxdepth 4 -not -path '*/.*' | sort");
    expect(find.command).toContain("find /workspace/uploaded_documents/notes");
    expect(find.action).not.toBe("auto_deny");
    expect(find.accessMode).toBe("read");
    expect(agy("ls -la /workspace/uploaded_documents/notes").action).not.toBe("auto_deny");
    expect(agy("echo hi > /workspace/uploaded_documents/notes/cv.md").action).toBe("auto_deny");
    expect(agy("find /workspace/uploaded_documents/notes -name '*.md' -delete").action).toBe("auto_deny");
  });

  it("still blocks a shell write into notes from a read-only session", () => {
    const { scope } = setup();
    const write = shell(
      "echo hi > /workspace/uploaded_documents/notes/cv.md",
      "Write uploaded_documents/notes/cv.md",
      scope
    );
    expect(write.action).toBe("auto_deny");
  });
});

describe("commands with parent paths", () => {
  const run = (command: string, scope: SessionPathScope) =>
    classifyPermissionRequest({ toolCall: { toolName: "Bash", kind: "execute", rawInput: { command } } }, scope);
  const setup = () => {
    const { roots, outsideDir } = createWorkspaceFixtures();
    fs.mkdirSync(path.join(roots.reposRoot, "app-a", "src", "server", "__tests__"), { recursive: true });
    const scope: SessionPathScope = { roots, repoName: "app-a", attachedResources: [] };
    return { scope, outsideDir };
  };
  const agentCommand = [
    "cd /workspace/repos/app-a; cat >> src/server/__tests__/x.test.ts <<'EOF'",
    "it('reads', async () => {",
    '  const { parse } = await import("../providers/claudeUsage.js");',
    "  expect(parse).toBeDefined();",
    "});",
    "EOF"
  ].join("\n");

  it("lets the agent write a file whose content mentions ../ (the refused command)", () => {
    const { scope } = setup();
    expect(run(agentCommand, scope).action).toBe("prompt");
    expect(run(agentCommand.replace("cat >> src", "tee -a src").replace("cat >>", "tee -a"), scope).action).toBe("prompt");
    expect(run("cat <<'EOF' > notes.md\nsee ../README\nEOF", scope).action).toBe("prompt");
  });

  it("checks heredoc bodies that are run, expanded or piped, as before", () => {
    const { scope } = setup();
    const body = "\ncat ../../outside_secret/host-secret.txt\nEOF";
    // Fed to an interpreter: the body is code.
    expect(run(`python3 - <<'EOF'${body}`, scope).action).toBe("auto_deny");
    expect(run(`sh <<'EOF'${body}`, scope).action).toBe("auto_deny");
    // Unquoted delimiter: $(...) in the body runs.
    expect(run(`cat > x.txt <<EOF\n$(cat ../../outside_secret/host-secret.txt)\nEOF`, scope).action).toBe("auto_deny");
    // Output piped on.
    expect(run(`cat <<'EOF' | sh${body}`, scope).action).toBe("auto_deny");
    expect(run(`tee x.sh <<'EOF' | sh${body}`, scope).action).toBe("auto_deny");
    // Never closed: everything is checked.
    expect(run("cat > x.txt <<'EOF'\n../../outside_secret", scope).action).toBe("auto_deny");
    // The file written is itself a path.
    expect(run("cat > ../../outside_secret/x.txt <<'EOF'\nhi\nEOF", scope).action).toBe("auto_deny");
  });

  it("resolves ../ against the folder the command cd-ed to, and refuses escapes", () => {
    const { scope } = setup();
    expect(run("cd /workspace/repos/app-a/src; cat ../README.md", scope).action).toBe("prompt");
    expect(run("cd /workspace/repos/app-a && cat src/../README.md", scope).action).toBe("prompt");
    expect(run("cat /workspace/repos/app-a/src/../README.md", scope).action).toBe("prompt");

    for (const escape of [
      "cat ../../outside_secret/host-secret.txt",
      "cd /workspace/repos/app-a; cat ../app-b/secret.txt",
      "cd /workspace/repos/app-a; cd ..; ls",
      "cd /workspace/repos/app-a/src; cd ../..; ls",
      "cd /workspace/repos/app-a; cat ../../outside_secret/host-secret.txt",
      "cat /workspace/repos/app-a/../app-b/secret.txt",
      "cd /workspace/repos/app-a; (cd ..; ls)",
      "cd /workspace/repos/app-a; ls $(cd ..; pwd)",
      "cd /workspace/repos/app-a; cd src; cat ../../app-b/secret.txt",
      "cd /workspace/repos/app-a; cat ~/../etc/passwd",
      "cd /workspace/repos/app-a; cat $HOME/../x",
      "cd /workspace/repos/app-a; cat ../*/secret.txt",
      "cd /workspace/repos/app-a; cp README.md ../app-b/",
      "src/../README.md",
      "cd src; cat ../README.md"
    ]) {
      expect(run(escape, scope).action, escape).toBe("auto_deny");
    }
  });

  it("refuses a ../ symlink route out of the repo", () => {
    const { scope, outsideDir } = setup();
    fs.symlinkSync(outsideDir, path.join(scope.roots.reposRoot, "app-a", "src", "link"));
    expect(run("cd /workspace/repos/app-a/src; cat link/../link/host-secret.txt", scope).action).toBe("auto_deny");
    // Text says src/outside_secret (inside); the kernel goes link -> outside_secret -> its parent.
    expect(run("cd /workspace/repos/app-a/src; cat link/../outside_secret/host-secret.txt", scope).action).toBe("auto_deny");
    expect(run("cat /workspace/repos/app-a/src/link/../outside_secret/host-secret.txt", scope).action).toBe("auto_deny");
    // A link the same command could create first.
    expect(run("cd /workspace/repos/app-a; ln -s / l; cat l/../etc/passwd", scope).action).toBe("auto_deny");
  });

  it("strips only bodies of heredocs written to a file", () => {
    expect(stripDataHeredocs("cat > a <<'E'\nsecret ../x\nE\nls")).toBe("cat > a <<'E'\nE\nls");
    expect(stripDataHeredocs("python3 - <<'E'\n../x\nE")).toBe("python3 - <<'E'\n../x\nE");
    expect(stripDataHeredocs("cat > a <<-'E'\n../x\n\tE")).toBe("cat > a <<-'E'\n\tE");
  });
});

describe("relay-ctl Path Guard classification (plan 28)", () => {
  const run = (command: string, scope: SessionPathScope) =>
    classifyPermissionRequest({ toolCall: { toolName: "run_command", kind: "execute", rawInput: { command } } }, scope);

  it("classifies clean read-only relay-ctl commands as Tier 0 allow", () => {
    const { roots } = createWorkspaceFixtures();
    const repoScope: SessionPathScope = { roots, repoName: "app-a", attachedResources: [] };
    const contextScope: SessionPathScope = {
      roots,
      repoName: null,
      attachedResources: [{ zone: "context", path: "team-a/patterns", kind: "directory" }]
    };

    for (const cmd of [
      "relay-ctl --help",
      "relay-ctl status",
      "relay-ctl status --json",
      "relay-ctl tasks --state failed --limit 10",
      "relay-ctl task task-123",
      "relay-ctl task task_123 --json",
      "relay-ctl verifications",
      "relay-ctl verification job-456",
      "relay-ctl sessions",
      "relay-ctl session sess-789 --limit 20",
      "relay-ctl logs app --tail 100",
      "relay-ctl monitor",
      "relay-ctl backups",
      "relay-ctl providers",
      "relay-ctl memory search oracle wallet",
      "relay-ctl memory get brain:doc-1 --json",
      "relay-ctl memory related brain:doc-1 --limit 5"
    ]) {
      const res = run(cmd, repoScope);
      expect(res.action, cmd).toBe("allow");
      expect(res.tier, cmd).toBe(0);
      expect(res.accessMode, cmd).toBe("read");
      expect(run(cmd, contextScope).action, `${cmd} (context)`).toBe("allow");
    }
  });

  it("keeps mutating and chained relay-ctl commands at Tier 1+ prompt", () => {
    const { roots } = createWorkspaceFixtures();
    const scope: SessionPathScope = { roots, repoName: "app-a", attachedResources: [] };

    for (const cmd of [
      "relay-ctl verify run",
      "relay-ctl verify run --video",
      "relay-ctl task run task-123",
      "relay-ctl task stop task-123",
      "relay-ctl memory propose --title \"Decision\" --kind decision --body \"Text\"",
      "relay-ctl memory search foo && echo hi",
      "relay-ctl status && echo hi",
      "relay-ctl status | cat",
      "relay-ctl status > out.txt",
      "relay-ctl task $(whoami)",
      "relay-ctl status; rm -rf tmp"
    ]) {
      const res = run(cmd, scope);
      expect(res.action, cmd).toBe("prompt");
      expect(res.tier, cmd).toBeGreaterThanOrEqual(1);
    }
  });

  it("parses clean mutating relay-ctl actions and rejects chained/read commands", () => {
    expect(parseMutatingRelayCtlAction("relay-ctl verify run")).toBe("verify:run");
    expect(parseMutatingRelayCtlAction("relay-ctl verify run --video --json")).toBe("verify:run");
    expect(parseMutatingRelayCtlAction("relay-ctl task run task-123")).toBe("task:run:task-123");
    expect(parseMutatingRelayCtlAction("relay-ctl task stop task_45 --json")).toBe("task:stop:task_45");
    expect(parseMutatingRelayCtlAction("relay-ctl status")).toBeNull();
    expect(parseMutatingRelayCtlAction("relay-ctl memory propose --title x --body y")).toBeNull();
    expect(parseMutatingRelayCtlAction("relay-ctl verify run && echo ok")).toBeNull();
    expect(parseMutatingRelayCtlAction("relay-ctl task run $(id)")).toBeNull();
    expect(parseMutatingRelayCtlAction("relay-ctl task run ../escape")).toBeNull();
  });
});


describe("reading hidden paths: allowed unless they hold secrets or agent config", () => {
  function setup() {
    const { roots } = createWorkspaceFixtures();
    const repo = path.join(roots.reposRoot, "app-a");
    for (const dir of [".github/workflows", ".relay", ".gemini", ".claude", ".cursor", ".agents", ".vscode", ".aider.tags.cache.v3"]) {
      fs.mkdirSync(path.join(repo, dir), { recursive: true });
    }
    const scope: SessionPathScope = {
      roots,
      repoName: "app-a",
      attachedResources: [{ zone: "context", path: "team-a", kind: "directory" }]
    };
    return { scope };
  }
  const readTool = (file: string) => ({ toolCall: { kind: "read", title: "Read", rawInput: { file_path: file } } });

  it("lets agents read config files that aren't secret", () => {
    const { scope } = setup();
    for (const file of [
      ".github/workflows/ci.yml",
      ".gitignore",
      ".gitattributes",
      ".env.example",
      ".env.sample",
      ".nvmrc",
      ".relay/services.json",
      ".vscode/settings.json",
      ".worktrees/feat/.github/workflows/ci.yml"
    ]) {
      expect(classifyPermissionRequest(readTool(`/workspace/repos/app-a/${file}`), scope).action, file).toBe("allow");
    }
  });

  it("refuses secrets, git internals and coding agents' config (agy, Claude, Cursor, MCP)", () => {
    const { scope } = setup();
    for (const file of [
      ".env",
      ".env.local",
      ".env.production",
      ".envrc",
      ".dev.vars",
      ".git/config",
      ".git-credentials",
      ".npmrc",
      ".yarnrc.yml",
      ".netrc",
      ".ssh/id_ed25519",
      ".aws/credentials",
      ".docker/config.json",
      ".config/gcloud/credentials.db",
      ".gemini/settings.json",
      ".gemini/antigravity/mcp_config.json",
      ".agy/config.json",
      ".claude/settings.local.json",
      ".cursor/mcp.json",
      ".agents/mcp_config.json",
      ".claude/settings.json",
      ".codex/config.toml",
      ".mcp.json",
      ".vscode/mcp.json",
      ".aider.tags.cache.v3/cache.db",
      ".worktrees/feat/.env",
      ".worktrees/feat/.git"
    ]) {
      expect(classifyPermissionRequest(readTool(`/workspace/repos/app-a/${file}`), scope).action, file).toBe("auto_deny");
    }
    // Same list in attached context.
    expect(classifyPermissionRequest(readTool("/workspace/context/team-a/.env.local"), scope).action).toBe("auto_deny");
  });

  it("matches names case-insensitively", () => {
    const { scope } = setup();
    expect(classifyPermissionRequest(readTool("/workspace/repos/app-a/.ENV"), scope).action).toBe("auto_deny");
    expect(classifyPermissionRequest(readTool("/workspace/repos/app-a/.Gemini/settings.json"), scope).action).toBe("auto_deny");
  });

  it("still refuses writes to any hidden path in the repo", () => {
    const { scope } = setup();
    for (const file of [".github/workflows/ci.yml", ".gitignore", ".relay/services.json"]) {
      expect(() => assertPathWithinScope(`/workspace/repos/app-a/${file}`, "write", scope), file).toThrow(PathGuardError);
    }
  });
});

describe("shell commands on read-only mounts", () => {
  function setup() {
    const { roots } = createWorkspaceFixtures();
    fs.mkdirSync(path.join(roots.contextRoot, "team-b"), { recursive: true });
    const scope: SessionPathScope = {
      roots,
      repoName: "app-a",
      attachedResources: [
        { zone: "context", path: "team-a", kind: "directory" },
        { zone: "repos", path: "app-b", kind: "directory" }
      ]
    };
    return { scope };
  }
  const bash = (command: string) => ({ toolCall: { kind: "execute", title: "Bash", rawInput: { command } } });

  it("lets ls, grep and cat read attached context and attached repos", () => {
    const { scope } = setup();
    for (const command of [
      "ls /workspace/context/team-a",
      "grep -rn guide /workspace/context/team-a/patterns",
      "cat /workspace/repos/app-b/secret.txt",
      "cd /workspace/repos/app-a && diff src/a.ts /workspace/context/team-a/patterns/guide.md"
    ]) {
      expect(classifyPermissionRequest(bash(command), scope).action, command).toBe("prompt");
    }
  });

  it("still refuses what the session can't read", () => {
    const { scope } = setup();
    for (const command of [
      "ls /workspace/context/team-b",
      "cat /workspace/context/team-a/.env.local",
      "ls /workspace/context",
      "ls /workspace/repos"
    ]) {
      expect(classifyPermissionRequest(bash(command), scope).action, command).toBe("auto_deny");
    }
  });

  it("keeps hidden paths in the active repo (mounted read-write) refused for shell commands", () => {
    const { scope } = setup();
    expect(classifyPermissionRequest(bash("cat /workspace/repos/app-a/.github/workflows/ci.yml"), scope).action).toBe(
      "auto_deny"
    );
    expect(classifyPermissionRequest(bash("rm -rf /workspace/repos/app-a/.git/hooks"), scope).action).toBe("auto_deny");
  });

  it("does not let the file tools write into a read-only mount", () => {
    const { scope } = setup();
    const write = { toolCall: { kind: "edit", title: "Write", rawInput: { file_path: "/workspace/context/team-a/x.md" } } };
    expect(classifyPermissionRequest(write, scope).action).toBe("auto_deny");
  });
});
