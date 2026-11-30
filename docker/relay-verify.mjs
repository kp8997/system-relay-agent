#!/usr/bin/env node
/*
 * relay-verify: verification job runner inside the sandbox image (Phase 13).
 *
 * Cheapest checks first, so a broken build never spends CPU on a browser:
 *   1. install dependencies (only if node_modules is missing)
 *   2. typecheck      (npm run typecheck, else tsc --noEmit when a tsconfig exists)
 *   3. tests          (npm test, when the project defines one)
 *   4. screenshots    (the agent's .relay/verify/*.spec.* via Playwright, else a built-in check
 *                      that serves the build and captures the home page at desktop and phone width)
 *   5. video          (only with --mode video; capped at 60 s, 1280x720)
 *
 * Usage: relay-verify --mode screenshots|video --out <dir relative to the repo>
 * Writes <out>/report.json and media files; exits 0 when every step passed or was skipped.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const mode = option("mode", "screenshots") === "video" ? "video" : "screenshots";
const outDir = path.resolve(option("out", ".relay/verify/out"));
fs.mkdirSync(outDir, { recursive: true });

const report = { mode, startedAt: new Date().toISOString(), steps: [], media: [] };
const pkgPath = path.resolve("package.json");
const pkg = fs.existsSync(pkgPath) ? JSON.parse(fs.readFileSync(pkgPath, "utf8")) : null;
const scripts = pkg?.scripts ?? {};
const VIDEO_SIZE = { width: 1280, height: 720 };

function tail(text, max = 4000) {
  return text.length > max ? `…${text.slice(-max)}` : text;
}

function run(command, commandArgs, { timeoutMs = 600_000, env = {} } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, commandArgs, {
      env: { ...process.env, CI: "1", FORCE_COLOR: "0", NO_COLOR: "1", ...env },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let output = "";
    const append = (chunk) => {
      output = (output + chunk.toString("utf8")).slice(-20_000);
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code: signal ? 124 : code ?? 1, output });
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: 127, output: String(error) });
    });
  });
}

async function step(name, fn) {
  const started = Date.now();
  try {
    const result = await fn();
    report.steps.push({ name, status: result.status, durationMs: Date.now() - started, detail: result.detail ?? "" });
    return result.status;
  } catch (error) {
    report.steps.push({ name, status: "failed", durationMs: Date.now() - started, detail: String(error?.stack ?? error) });
    return "failed";
  }
}

const npmCmd = "npm";
const fromRun = (result) => ({ status: result.code === 0 ? "passed" : "failed", detail: tail(result.output) });

await step("Install dependencies", async () => {
  if (!pkg) return { status: "skipped", detail: "No package.json" };
  if (fs.existsSync("node_modules")) return { status: "skipped", detail: "node_modules already present" };
  // Use the repo's own package manager: npm ignores pnpm-lock.yaml and would resolve fresh versions.
  if (fs.existsSync("pnpm-lock.yaml")) return fromRun(await run("pnpm", ["install", "--frozen-lockfile"]));
  const lock = fs.existsSync("package-lock.json");
  return fromRun(await run(npmCmd, lock ? ["ci", "--no-audit", "--no-fund"] : ["install", "--no-audit", "--no-fund"]));
});

const typecheck = await step("Typecheck", async () => {
  if (scripts.typecheck) return fromRun(await run(npmCmd, ["run", "typecheck"]));
  if (fs.existsSync("tsconfig.json") && fs.existsSync("node_modules/.bin/tsc")) {
    return fromRun(await run("node_modules/.bin/tsc", ["--noEmit"]));
  }
  return { status: "skipped", detail: "No typecheck script or tsconfig" };
});

const tests = await step("Tests", async () => {
  const test = scripts.test ?? "";
  if (!test || /no test specified/i.test(test)) return { status: "skipped", detail: "No test script" };
  return fromRun(await run(npmCmd, ["test"], { timeoutMs: 900_000 }));
});

const specDir = path.resolve(".relay/verify");
const specs = fs.existsSync(specDir)
  ? fs.readdirSync(specDir).filter((name) => /\.spec\.(ts|js|mjs|cjs)$/.test(name))
  : [];

function collectMedia(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectMedia(full);
    } else if (/\.(png|jpe?g|webm)$/i.test(entry.name)) {
      const target = path.join(outDir, `${report.media.length + 1}-${entry.name}`);
      if (full !== target) fs.copyFileSync(full, target);
      report.media.push({ file: path.basename(target), kind: entry.name.endsWith(".webm") ? "video" : "screenshot" });
    }
  }
}

/**
 * Let agent specs `import "@playwright/test"` from the global install. NODE_PATH covers CommonJS
 * only; in a `"type": "module"` repo Playwright loads specs as ES modules, which ignore it. Node
 * looks for node_modules next to the spec first, so link the global folder there for this run
 * (it also wins over a different Playwright version in the repo's own node_modules).
 */
function linkGlobalModules() {
  const link = path.join(specDir, "node_modules");
  if (fs.existsSync(link)) return () => {};
  const globalRoot = (process.env.NODE_PATH || "/usr/local/lib/node_modules").split(path.delimiter)[0];
  try {
    fs.symlinkSync(globalRoot, link, "dir");
  } catch {
    return () => {};
  }
  return () => {
    try { fs.unlinkSync(link); } catch { /* already gone */ }
  };
}

/**
 * The folder to serve for the built-in check: build output first (one level down too, e.g.
 * dist/web), then public/ and the repo root for plain static sites. A Vite repo also has an
 * index.html at its root, but that's the unbuilt source page and renders blank when served.
 */
function findServeDir() {
  const candidates = [];
  for (const base of ["dist", "build", "out"]) {
    candidates.push(base);
    if (fs.existsSync(base) && fs.statSync(base).isDirectory()) {
      for (const entry of fs.readdirSync(base, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.isDirectory()) candidates.push(path.join(base, entry.name));
      }
    }
  }
  candidates.push("public", ".");
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "index.html"))) return path.resolve(dir);
  }
  return null;
}

function serveStatic(root) {
  const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".json": "application/json", ".woff2": "font/woff2" };
  const server = http.createServer((req, res) => {
    const urlPath = decodeURIComponent((req.url ?? "/").split("?")[0]);
    let file = path.join(root, urlPath);
    if (!file.startsWith(root)) {
      res.writeHead(403).end();
      return;
    }
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, "index.html");
    if (!fs.existsSync(file)) file = path.join(root, "index.html");
    res.writeHead(200, { "Content-Type": types[path.extname(file)] ?? "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(4173, "127.0.0.1", () => resolve(server)));
}

/** .relay/verify.json: { "start": "npm run preview -- --port 4173", "url": "http://127.0.0.1:4173" } */
const verifyConfigPath = path.resolve(".relay/verify.json");
const verifyConfig = fs.existsSync(verifyConfigPath) ? JSON.parse(fs.readFileSync(verifyConfigPath, "utf8")) : {};

async function waitForUrl(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await new Promise((resolve) => {
      const req = http.get(url, (res) => {
        res.resume();
        resolve((res.statusCode ?? 500) < 500);
      });
      req.on("error", () => resolve(false));
      req.setTimeout(2_000, () => req.destroy());
    });
    if (ok) return true;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}

/** Start the app for the browser checks: the repo's own start command, else a static server. */
async function startApp() {
  if (typeof verifyConfig.start === "string" && verifyConfig.start.trim()) {
    const url = typeof verifyConfig.url === "string" ? verifyConfig.url : "http://127.0.0.1:4173";
    const child = spawn("sh", ["-c", verifyConfig.start], {
      env: { ...process.env, PORT: "4173", BROWSER: "none" },
      stdio: "ignore",
      detached: true
    });
    if (!(await waitForUrl(url, 90_000))) {
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
      throw new Error(`The app didn't respond at ${url} within 90 s (start: ${verifyConfig.start})`);
    }
    return { url, stop: () => { try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ } } };
  }
  if (scripts.build) {
    const built = await run(npmCmd, ["run", "build"]);
    if (built.code !== 0) throw new Error(`Build failed:\n${tail(built.output)}`);
  }
  const root = findServeDir();
  if (!root) return null;
  const server = await serveStatic(root);
  return {
    url: "http://127.0.0.1:4173",
    served: path.relative(process.cwd(), root) || ".",
    stop: () => server.close()
  };
}

if (typecheck === "failed" || tests === "failed") {
  report.steps.push({ name: "Screenshots", status: "skipped", durationMs: 0, detail: "Skipped because an earlier check failed" });
} else if (specs.length > 0) {
  await step(mode === "video" ? "Screenshots and video (agent spec)" : "Screenshots (agent spec)", async () => {
    const config = path.join(outDir, "playwright.config.cjs");
    fs.writeFileSync(
      config,
      `module.exports = {
  testDir: ${JSON.stringify(specDir)},
  testMatch: /\\.spec\\.(ts|js|mjs|cjs)$/,
  outputDir: ${JSON.stringify(path.join(outDir, "pw"))},
  timeout: 60000,
  workers: 1,
  retries: 0,
  reporter: [["line"]],
  use: {
    viewport: ${JSON.stringify(VIDEO_SIZE)},
    screenshot: "on",
    video: ${mode === "video" ? `{ mode: "on", size: ${JSON.stringify(VIDEO_SIZE)} }` : `"off"`},
    trace: "off",
    baseURL: process.env.RELAY_VERIFY_BASE_URL || "http://127.0.0.1:4173"
  }
};
`
    );
    const app = await startApp();
    const unlinkGlobalModules = linkGlobalModules();
    try {
      const result = await run("playwright", ["test", "--config", config], {
        timeoutMs: 600_000,
        env: app ? { RELAY_VERIFY_BASE_URL: app.url } : {}
      });
      collectMedia(path.join(outDir, "pw"));
      return fromRun(result);
    } finally {
      unlinkGlobalModules();
      app?.stop();
    }
  });
} else {
  await step(mode === "video" ? "Screenshots and video (built-in)" : "Screenshots (built-in)", async () => {
    const app = await startApp();
    if (!app) return { status: "skipped", detail: "Nothing to open: no index.html and no start command in .relay/verify.json" };
    const baseUrl = app.url.replace(/\/$/, "");
    try {
      // ES modules ignore NODE_PATH: load the globally installed Playwright explicitly.
      const requireGlobal = createRequire(path.join(process.env.NODE_PATH || "/usr/local/lib/node_modules", "_.js"));
      const { chromium } = requireGlobal("playwright");
      const browser = await chromium.launch();
      try {
        for (const [label, viewport] of [["desktop", { width: 1280, height: 800 }], ["phone", { width: 390, height: 844 }]]) {
          const page = await browser.newPage({ viewport });
          await page.goto(`${baseUrl}/`, { waitUntil: "networkidle", timeout: 30_000 });
          const file = `${report.media.length + 1}-home-${label}.png`;
          await page.screenshot({ path: path.join(outDir, file), fullPage: true });
          report.media.push({ file, kind: "screenshot" });
          await page.close();
        }
        if (mode === "video") {
          const context = await browser.newContext({ viewport: VIDEO_SIZE, recordVideo: { dir: path.join(outDir, "video"), size: VIDEO_SIZE } });
          const page = await context.newPage();
          await page.goto(`${baseUrl}/`, { waitUntil: "networkidle", timeout: 30_000 });
          const height = await page.evaluate(() => document.body.scrollHeight);
          for (let y = 0; y < Math.min(height, 20_000); y += 400) {
            await page.mouse.wheel(0, 400);
            await page.waitForTimeout(250);
          }
          await page.waitForTimeout(1_000);
          await context.close();
          collectMedia(path.join(outDir, "video"));
        }
      } finally {
        await browser.close();
      }
    } finally {
      app.stop();
    }
    return { status: "passed", detail: `Opened ${baseUrl}${app.served ? ` (serving ${app.served}/)` : ""}` };
  });
}

report.endedAt = new Date().toISOString();
report.passed = report.steps.every((item) => item.status !== "failed");
fs.writeFileSync(path.join(outDir, "report.json"), JSON.stringify(report, null, 2));
process.exit(report.passed ? 0 : 1);
