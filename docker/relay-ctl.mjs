#!/usr/bin/env node
/*
 * relay-ctl: CLI for sandboxed agents to query the relay broker (Plan 28).
 *
 * Talks to the relay over RELAY_BROKER_SOCKET (/run/relay-broker/broker.sock)
 * using RELAY_BROKER_TOKEN (<sessionId>:<hmac>). Zero external dependencies.
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const DEFAULT_SOCKET = "/run/relay-broker/broker.sock";

const HELP_TEXT = `Usage: relay-ctl <command> [args] [options]

Commands:
  status                                  Show session scope and broker status
  tasks [--all] [--state S] [--limit N]   List tasks (default: active repo)
  task <id>                               Show task details and run history
  task run <id>                           Trigger a task run (PR D)
  task stop <id>                          Stop a running task (PR D)
  verifications [--all] [--session ID] [--task ID] [--state S] [--limit N]
                                          List verification jobs
  verification <id>                       Show verification steps, errors, and media
  verify publish [--video]                Publish /workspace/outputs/.verify/ and upload to Drive
  verify run [--video]                    Alias for verify publish
  sessions [--all] [--limit N]            List sessions
  session <id> [--limit N]                Show recent messages and approvals
  memory search <query> [--scope S] [--all] [--include-superseded] [--limit N]
                                          Search Second Brain, sessions, docs, artifacts
  memory get <id> [--all]                 Fetch full memory item by ID
  memory related <id> [--all] [--limit N] Fetch graph edges & semantic neighbors
  memory propose --title T [--kind K] [--body M | --body-file P] [--repos R] [--tags T] [--supersedes ID]
                                          Propose a new Brain note (requires user approval)
  skill save <folder> [--name N]          Save a skill folder (SKILL.md + text files) as a global
                                          skill for every agent and repo (asks the user every time)
  logs [target] [--tail N] [--since D]    Tail allowlisted relay container logs (PR C)
  monitor                                 Show host/container monitor snapshot (PR C)
  backups [--limit N]                     Show backup status and jobs (PR C)
  providers                               Show non-secret provider status/quota (PR C)

Options:
  --json                                  Print raw JSON response
  -h, --help                              Show this help
`;

function parseArgs(argv) {
  const positionals = [];
  const flags = new Map();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      flags.set("help", true);
    } else if (arg === "--json" || arg === "--all" || arg === "--video" || arg === "--include-superseded") {
      flags.set(arg.slice(2), true);
    } else if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq >= 0) {
        flags.set(arg.slice(2, eq), arg.slice(eq + 1));
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith("-")) {
        flags.set(arg.slice(2), argv[i + 1]);
        i += 1;
      } else {
        throw new Error(`Missing value for ${arg}`);
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function buildQuery(entries) {
  const params = new URLSearchParams();
  for (const [key, value] of entries) {
    if (value !== undefined && value !== null && value !== "") {
      params.set(key, String(value));
    }
  }
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

/** Text files of a skill folder, as `{ path, content }` with `/` separators. Hidden entries are skipped. */
function readSkillFolder(dir) {
  const root = path.resolve(dir);
  if (!fs.existsSync(path.join(root, "SKILL.md"))) {
    throw new Error(`${root} has no SKILL.md`);
  }
  const files = [];
  const walk = (current, prefix) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const full = path.join(current, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) throw new Error(`Symbolic links aren't allowed in a skill (${rel})`);
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        const content = fs.readFileSync(full, "utf8");
        if (content.includes("\0")) throw new Error(`Only text files can be saved in a skill (${rel})`);
        files.push({ path: rel, content });
      }
    }
  };
  walk(root, "");
  return files;
}

function resolveRoute(positionals, flags) {
  const [cmd, sub, rest] = positionals;
  const flagStr = (key) => {
    const val = flags.get(key);
    return typeof val === "string" ? val : undefined;
  };
  const allFlag = flags.get("all") ? "1" : undefined;

  switch (cmd) {
    case "status":
      return { method: "GET", path: "/broker/health", view: "status" };
    case "tasks":
      return {
        method: "GET",
        path: `/broker/tasks${buildQuery([
          ["all", allFlag],
          ["state", flagStr("state")],
          ["limit", flagStr("limit")]
        ])}`,
        view: "tasks"
      };
    case "task":
      if (!sub) throw new Error("Usage: relay-ctl task <id> | task run <id> | task stop <id>");
      if (sub === "run") {
        if (!rest) throw new Error("Usage: relay-ctl task run <id>");
        return { method: "POST", path: `/broker/tasks/${encodeURIComponent(rest)}/run`, view: "task_run" };
      }
      if (sub === "stop") {
        if (!rest) throw new Error("Usage: relay-ctl task stop <id>");
        return { method: "POST", path: `/broker/tasks/${encodeURIComponent(rest)}/stop`, view: "task_stop" };
      }
      return { method: "GET", path: `/broker/tasks/${encodeURIComponent(sub)}`, view: "task" };
    case "verifications":
      return {
        method: "GET",
        path: `/broker/verifications${buildQuery([
          ["all", allFlag],
          ["sessionId", flagStr("session")],
          ["taskId", flagStr("task")],
          ["state", flagStr("state")],
          ["limit", flagStr("limit")]
        ])}`,
        view: "verifications"
      };
    case "verification":
      if (!sub) throw new Error("Usage: relay-ctl verification <id>");
      return { method: "GET", path: `/broker/verifications/${encodeURIComponent(sub)}`, view: "verification" };
    case "verify":
      if (sub === "publish") {
        return {
          method: "POST",
          path: "/broker/verify/publish",
          body: { kind: flags.get("video") ? "video" : "screenshots" },
          view: "verify_publish"
        };
      }
      if (sub === "run") {
        return {
          method: "POST",
          path: "/broker/verify/run",
          body: { kind: flags.get("video") ? "video" : "screenshots" },
          view: "verify_run"
        };
      }
      throw new Error("Usage: relay-ctl verify publish [--video] | verify run [--video]");
    case "sessions":
      return {
        method: "GET",
        path: `/broker/sessions${buildQuery([
          ["all", allFlag],
          ["limit", flagStr("limit")]
        ])}`,
        view: "sessions"
      };
    case "session":
      if (!sub) throw new Error("Usage: relay-ctl session <id> [--limit N]");
      return {
        method: "GET",
        path: `/broker/sessions/${encodeURIComponent(sub)}/messages${buildQuery([
          ["limit", flagStr("limit")]
        ])}`,
        view: "session"
      };
    case "logs":
      return {
        method: "GET",
        path: `/broker/logs${buildQuery([
          ["target", sub],
          ["tail", flagStr("tail")],
          ["since", flagStr("since")]
        ])}`,
        view: "logs"
      };
    case "monitor":
      return { method: "GET", path: "/broker/monitor", view: "monitor" };
    case "backups":
      return {
        method: "GET",
        path: `/broker/backups${buildQuery([["limit", flagStr("limit")]])}`,
        view: "backups"
      };
    case "providers":
      return { method: "GET", path: "/broker/providers", view: "providers" };
    case "memory": {
      const splitComma = (raw) =>
        typeof raw === "string"
          ? raw
              .split(",")
              .map((v) => v.trim())
              .filter(Boolean)
          : [];
      if (sub === "search") {
        const query = positionals.slice(2).join(" ").trim();
        if (!query) throw new Error("Usage: relay-ctl memory search <query>");
        return {
          method: "GET",
          path: `/broker/memory/search${buildQuery([
            ["q", query],
            ["scope", flagStr("scope")],
            ["all", allFlag],
            ["includeSuperseded", flags.get("include-superseded") ? "1" : undefined],
            ["limit", flagStr("limit")]
          ])}`,
          view: "memory_search"
        };
      }
      if (sub === "get") {
        if (!rest) throw new Error("Usage: relay-ctl memory get <id>");
        return {
          method: "GET",
          path: `/broker/memory/items/${encodeURIComponent(rest)}${buildQuery([["all", allFlag]])}`,
          view: "memory_get"
        };
      }
      if (sub === "related") {
        if (!rest) throw new Error("Usage: relay-ctl memory related <id>");
        return {
          method: "GET",
          path: `/broker/memory/items/${encodeURIComponent(rest)}/related${buildQuery([
            ["all", allFlag],
            ["limit", flagStr("limit")]
          ])}`,
          view: "memory_related"
        };
      }
      if (sub === "propose") {
        const title = flagStr("title");
        if (!title) throw new Error("Usage: relay-ctl memory propose --title <title> [--body <text> | --body-file <path>]");
        const bodyFile = flagStr("body-file");
        const content = bodyFile ? fs.readFileSync(bodyFile, "utf8") : (flagStr("body") ?? "");
        return {
          method: "POST",
          path: "/broker/memory/propose",
          body: {
            title,
            content,
            kind: flagStr("kind") ?? "til",
            repos: splitComma(flagStr("repos")),
            tags: splitComma(flagStr("tags")),
            supersedes: splitComma(flagStr("supersedes")),
            derivedFrom: splitComma(flagStr("derived-from")),
            links: splitComma(flagStr("links"))
          },
          view: "memory_propose"
        };
      }
      throw new Error("Usage: relay-ctl memory <search|get|related|propose> ...");
    }
    case "skill": {
      if (sub !== "save" || !rest) {
        throw new Error("Usage: relay-ctl skill save <folder> [--name <skill-name>]");
      }
      return {
        method: "POST",
        path: "/broker/skills/save",
        body: { name: flagStr("name") ?? path.basename(path.resolve(rest)), files: readSkillFolder(rest) },
        view: "skill_save"
      };
    }
    default:
      throw new Error(`Unknown command "${cmd ?? ""}". Run "relay-ctl --help" for usage.`);
  }
}

function callBroker(socketPath, token, route) {
  const payload = route.body !== undefined ? JSON.stringify(route.body) : null;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
    ...(payload !== null
      ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }
      : {})
  };
  return new Promise((resolve, reject) => {
    const req = http.request(
      { socketPath, path: route.path, method: route.method, headers },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed;
          try {
            parsed = text ? JSON.parse(text) : {};
          } catch {
            parsed = { raw: text };
          }
          resolve({ status: res.statusCode ?? 500, body: parsed });
        });
      }
    );
    req.on("error", reject);
    if (payload !== null) {
      req.write(payload);
    }
    req.end();
  });
}

function formatText(view, data) {
  switch (view) {
    case "status":
      return [
        `Session: ${data.sessionId}`,
        `Repo: ${data.repoName ?? "(context-only)"}`,
        `Autonomy: ${data.autonomy}`,
        `Admin diagnostics: ${data.adminGranted ? "yes" : "no"}`
      ].join("\n");
    case "tasks": {
      const tasks = data.tasks ?? [];
      if (tasks.length === 0) return "No tasks found.";
      return tasks
        .map(
          (t) =>
            `${t.id}  [${t.state}]  ${t.repo ?? "-"}  autonomy=${t.autonomy}  verify=${t.verify}  ${t.title}${t.lastError ? `  err=${t.lastError}` : ""}`
        )
        .join("\n");
    }
    case "task": {
      const t = data.task;
      const runs = data.runs ?? [];
      const lines = [
        `Task ${t.id}: ${t.title}`,
        `State: ${t.state} | Repo: ${t.repo ?? "-"} | Autonomy: ${t.autonomy} | Verify: ${t.verify} | Attempts: ${t.attempts}`
      ];
      if (t.lastError) lines.push(`Last error: ${t.lastError}`);
      lines.push(`Runs (${runs.length}):`);
      for (const r of runs) {
        lines.push(
          `  #${r.attempt} [${r.state}] session=${r.sessionId ?? "-"} started=${r.startedAt}${r.error ? ` error=${r.error}` : ""}${r.summary ? ` summary=${r.summary}` : ""}`
        );
      }
      return lines.join("\n");
    }
    case "verifications": {
      const jobs = data.jobs ?? [];
      if (jobs.length === 0) return "No verification jobs found.";
      return jobs
        .map(
          (j) =>
            `${j.id}  [${j.state}]  ${j.repoName}  kind=${j.kind}  session=${j.sessionId}${j.error ? `  err=${j.error}` : ""}`
        )
        .join("\n");
    }
    case "verification": {
      const j = data.job;
      const media = data.media ?? [];
      const lines = [
        `Verification ${j.id} [${j.state}] (${j.kind}) repo=${j.repoName} session=${j.sessionId}`
      ];
      if (j.commitSha) lines.push(`Commit: ${j.commitSha}`);
      if (j.error) lines.push(`Error: ${j.error}`);
      lines.push(`Steps (${(j.steps ?? []).length}):`);
      for (const s of j.steps ?? []) {
        lines.push(`  - ${s.name}: ${s.status} (${s.durationMs}ms)${s.detail ? `\n    ${s.detail}` : ""}`);
      }
      if (media.length > 0) {
        lines.push(`Media (${media.length}):`);
        for (const m of media) {
          lines.push(`  - ${m.filename} (${m.kind}, ${m.sizeBytes} bytes)`);
        }
      }
      return lines.join("\n");
    }
    case "sessions": {
      const sessions = data.sessions ?? [];
      if (sessions.length === 0) return "No sessions found.";
      return sessions
        .map(
          (s) =>
            `${s.id}  ${s.repoName ?? "(context-only)"}  ${s.providerId}  autonomy=${s.autonomy}  updated=${s.updatedAt}  ${s.title}`
        )
        .join("\n");
    }
    case "session": {
      const s = data.session;
      const messages = data.messages ?? [];
      const approvals = data.approvals ?? [];
      const lines = [
        `Session ${s.id}: ${s.title} (${s.repoName ?? "context-only"}, ${s.providerId}, autonomy=${s.autonomy})`,
        `Messages (${messages.length}):`
      ];
      for (const m of messages) {
        lines.push(`  [${m.role} ${m.createdAt}] ${m.content}`);
      }
      if (approvals.length > 0) {
        lines.push(`Recent approvals (${approvals.length}):`);
        for (const a of approvals) {
          lines.push(`  - ${a.toolName} (tier ${a.tier}, ${a.status}): ${a.title}`);
        }
      }
      return lines.join("\n");
    }
    case "logs": {
      const lines = data.lines ?? [];
      const header = `Container ${data.container} (${lines.length} lines${data.truncated ? ", truncated" : ""}):`;
      return lines.length === 0 ? `${header}\n(no log lines)` : [header, ...lines].join("\n");
    }
    case "monitor": {
      const m = data.metrics ?? {};
      const host = m.host ?? {};
      const mem = host.memory ?? {};
      const toGiB = (b) => (typeof b === "number" ? `${(b / 1024 ** 3).toFixed(1)} GiB` : "?");
      const lines = [
        `Sampled: ${m.sampledAt ?? "?"}`,
        `Host: cpu=${host.cpuPercent ?? "?"}% (${host.cpuCount ?? "?"} cores)  mem=${toGiB(mem.usedBytes)} / ${toGiB(mem.totalBytes)}`
      ];
      const disks = m.disks ?? [];
      if (disks.length > 0) {
        lines.push(
          `Disks: ${disks.map((d) => `${d.label}=${toGiB(d.usedBytes)}/${toGiB(d.totalBytes)}`).join(", ")}`
        );
      }
      const containers = m.containers?.items ?? [];
      lines.push(`Containers (${containers.length}):`);
      for (const c of containers) {
        lines.push(`  - ${c.name} [${c.status}] cpu=${c.cpuPercent ?? "?"}% mem=${toGiB(c.memoryUsedBytes)}`);
      }
      for (const item of data.repoImages ?? []) {
        lines.push(`Repo image: ${item.repoName} [${item.state}]${item.reason ? ` ${item.reason}` : ""}`);
      }
      for (const item of data.repoServices ?? []) {
        lines.push(`Repo services: ${item.repoName} [${item.state}]${item.reason ? ` ${item.reason}` : ""}`);
      }
      return lines.join("\n");
    }
    case "backups": {
      const s = data.status ?? {};
      const jobs = data.jobs ?? [];
      const lines = [
        `Storage backend: ${s.backend ?? "off"} (${s.enabled ? "enabled" : "disabled"})`,
        `Recent jobs (${jobs.length}):`
      ];
      for (const j of jobs) {
        lines.push(
          `  - ${j.kind}${j.target ? ` (${j.target})` : ""} [${j.state}] attempts=${j.attempts}${j.lastError ? ` error=${j.lastError}` : ""}`
        );
      }
      return lines.join("\n");
    }
    case "providers": {
      const providers = data.providers ?? [];
      if (providers.length === 0) return "No providers registered.";
      return providers
        .map((p) => {
          const auth = p.status?.authenticated ? "authenticated" : p.status?.error ? `error=${p.status.error}` : "not signed in";
          return `${p.id}${p.isDefault ? " (default)" : ""}: ${auth}`;
        })
        .join("\n");
    }
    case "verify_publish":
    case "verify_run": {
      const j = data.job ?? {};
      const lines = [
        `${j.state === "passed" || j.state === "failed" ? "Published" : "Started"} verification ${j.id} [${j.state}] (${j.kind}) for ${j.repoName}`
      ];
      if (Array.isArray(j.media) && j.media.length > 0) {
        lines.push(`Media (${j.media.length}): ${j.media.map((m) => m.filename).join(", ")}`);
      }
      if (j.driveFolderUrl) {
        lines.push(`Google Drive: ${j.driveFolderUrl}`);
      } else if (j.driveError) {
        lines.push(`Google Drive error: ${j.driveError}`);
      }
      return lines.join("\n");
    }
    case "task_run": {
      const t = data.task ?? {};
      return `Queued task ${t.id} [${t.state}]: ${t.title}`;
    }
    case "task_stop": {
      const t = data.task ?? {};
      return `Stopped task ${t.id} [${t.state}]: ${t.title}`;
    }
    case "memory_search": {
      const hits = data.hits ?? [];
      if (hits.length === 0) return "No matching memory items.";
      const header = data.fallback ? `[local fallback: ${data.fallback}]` : `[state: ${data.state}]`;
      return [
        header,
        ...hits.map(
          (h) =>
            `${h.id}  [${h.sourceKind}${h.brainKind ? `/${h.brainKind}` : ""}${h.status !== "active" ? `/${h.status}` : ""}]  ${h.title}${h.snippet ? `\n    ${h.snippet}` : ""}`
        )
      ].join("\n");
    }
    case "memory_get": {
      const item = data.item;
      if (!item) return "Memory item not found.";
      return [
        `${item.id}  [${item.sourceKind}/${item.status}]  ${item.title}`,
        item.filePath ? `Path: ${item.filePath}` : null,
        item.repoName ? `Repo: ${item.repoName}` : null,
        "",
        item.content ?? ""
      ]
        .filter((line) => line !== null)
        .join("\n");
    }
    case "memory_related": {
      const related = data.related ?? [];
      if (related.length === 0) return "No related memory items.";
      return related
        .map(
          (r) =>
            `${r.item.id}  [${r.relation} ${r.direction} ${r.hops}h]  ${r.item.title}`
        )
        .join("\n");
    }
    case "memory_propose": {
      const n = data.note ?? {};
      return `Proposed and saved Brain note ${n.id ?? ""}: ${n.title ?? ""} (${n.relativePath ?? ""})`;
    }
    case "skill_save":
      return `Saved global skill "${data.name}". New sessions load it; use it as /${data.name}.`;
    default:
      return JSON.stringify(data, null, 2);
  }
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  if (flags.get("help") || positionals.length === 0) {
    process.stdout.write(HELP_TEXT);
    return;
  }

  const token = process.env.RELAY_BROKER_TOKEN?.trim();
  if (!token) {
    process.stderr.write("relay-ctl: RELAY_BROKER_TOKEN is not set (broker disabled for this session)\n");
    process.exitCode = 1;
    return;
  }

  const socketPath = process.env.RELAY_BROKER_SOCKET?.trim() || DEFAULT_SOCKET;
  const route = resolveRoute(positionals, flags);
  const { status, body } = await callBroker(socketPath, token, route);
  const asJson = Boolean(flags.get("json"));

  if (status < 200 || status >= 300) {
    if (asJson) {
      process.stderr.write(`${JSON.stringify(body, null, 2)}\n`);
    } else {
      const msg = typeof body?.message === "string" ? body.message : JSON.stringify(body);
      process.stderr.write(`relay-ctl: HTTP ${status} (${body?.error ?? "error"}): ${msg}\n`);
    }
    process.exitCode = 1;
    return;
  }

  process.stdout.write(`${asJson ? JSON.stringify(body, null, 2) : formatText(route.view, body)}\n`);
}

main().catch((error) => {
  process.stderr.write(`relay-ctl: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
