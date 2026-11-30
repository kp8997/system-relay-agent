import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

/**
 * Runs the real `docker/relay-verify.mjs` (the verification container's runner) on small fixture
 * repos. The install tests need no browser; the browser tests run where the global Playwright
 * and its Chromium are installed (the sandbox image), and are skipped elsewhere.
 */

const SCRIPT = path.resolve("docker/relay-verify.mjs");
const GLOBAL_MODULES = process.env.RELAY_VERIFY_NODE_PATH ?? "/usr/local/lib/node_modules";
const BROWSERS = process.env.PLAYWRIGHT_BROWSERS_PATH ?? "/ms-playwright";
const hasPlaywright =
  fs.existsSync(path.join(GLOBAL_MODULES, "@playwright", "test")) &&
  fs.existsSync(BROWSERS) &&
  fs.readdirSync(BROWSERS).some((name) => name.startsWith("chromium"));

interface Report {
  passed: boolean;
  steps: Array<{ name: string; status: string; detail: string }>;
  media: Array<{ file: string; kind: string }>;
}

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeRepo(files: Record<string, string>): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "relay-verify-script-"));
  tempDirs.push(repo);
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    fs.writeFileSync(path.join(repo, name), content);
  }
  return repo;
}

/** Fake package managers that record how they were called and create node_modules. */
function fakeBin(log: string): string {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "relay-verify-bin-"));
  tempDirs.push(bin);
  for (const name of ["npm", "pnpm"]) {
    const file = path.join(bin, name);
    fs.writeFileSync(file, `#!/bin/sh\necho "${name} $*" >> "${log}"\nmkdir -p node_modules\n`);
    fs.chmodSync(file, 0o755);
  }
  return bin;
}

async function runVerify(repo: string, extraPath?: string): Promise<{ code: number; report: Report }> {
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_PATH: GLOBAL_MODULES, PLAYWRIGHT_BROWSERS_PATH: BROWSERS };
  // Local addresses only: keep any outbound proxy away from the app under test.
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"]) {
    delete env[key];
  }
  if (extraPath) {
    env.PATH = `${extraPath}${path.delimiter}${env.PATH ?? ""}`;
  }
  const code = await new Promise<number>((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, "--mode", "screenshots", "--out", ".relay/verify/out-test"], {
      cwd: repo,
      env,
      stdio: "ignore"
    });
    child.on("close", (exit) => resolve(exit ?? 1));
  });
  const report = JSON.parse(
    fs.readFileSync(path.join(repo, ".relay/verify/out-test/report.json"), "utf8")
  ) as Report;
  return { code, report };
}

const stepNamed = (report: Report, prefix: string) => report.steps.find((s) => s.name.startsWith(prefix));

describe("relay-verify install step", () => {
  it("installs a pnpm repo with pnpm and its lockfile", async () => {
    const log = path.join(os.tmpdir(), `relay-verify-log-${process.pid}-pnpm`);
    tempDirs.push(log);
    const repo = makeRepo({ "package.json": JSON.stringify({ name: "fixture" }), "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" });
    const { code, report } = await runVerify(repo, fakeBin(log));
    expect(fs.readFileSync(log, "utf8").trim()).toBe("pnpm install --frozen-lockfile");
    expect(stepNamed(report, "Install")?.status).toBe("passed");
    expect(code).toBe(0);
  });

  it("keeps npm ci for npm repos", async () => {
    const log = path.join(os.tmpdir(), `relay-verify-log-${process.pid}-npm`);
    tempDirs.push(log);
    const repo = makeRepo({ "package.json": JSON.stringify({ name: "fixture" }), "package-lock.json": "{}" });
    await runVerify(repo, fakeBin(log));
    expect(fs.readFileSync(log, "utf8").trim()).toBe("npm ci --no-audit --no-fund");
  });
});

describe.skipIf(!hasPlaywright)("relay-verify browser checks", () => {
  it("runs an agent spec that imports @playwright/test in an ESM repo", async () => {
    const repo = makeRepo({
      "package.json": JSON.stringify({ name: "fixture", type: "module" }),
      "node_modules/.keep": "",
      "index.html": "<!doctype html><title>Fixture</title><h1>Hello from the fixture</h1>",
      ".relay/verify/home.spec.ts": [
        'import { expect, test } from "@playwright/test";',
        'test("home", async ({ page }) => {',
        '  await page.goto("/");',
        '  await expect(page.getByRole("heading", { name: "Hello from the fixture" })).toBeVisible();',
        '  await page.screenshot({ path: test.info().outputPath("home.png") });',
        "});"
      ].join("\n")
    });
    const { code, report } = await runVerify(repo);
    const spec = stepNamed(report, "Screenshots (agent spec)");
    expect(spec?.detail).not.toContain("Cannot find package");
    expect(spec?.status).toBe("passed");
    expect(report.media.map((m) => m.file)).toContain("1-home.png");
    // The temporary link to the global modules is gone again.
    expect(fs.existsSync(path.join(repo, ".relay/verify/node_modules"))).toBe(false);
    expect(code).toBe(0);
  }, 120_000);

  it("serves the build output, not the unbuilt index.html at the repo root", async () => {
    const repo = makeRepo({
      "package.json": JSON.stringify({ name: "fixture", type: "module", scripts: { build: "node build.js" } }),
      "node_modules/.keep": "",
      // Vite-style source page: blank when served as-is.
      "index.html": '<!doctype html><div id="root"></div><script type="module" src="/src/main.tsx"></script>',
      "build.js":
        'import fs from "node:fs"; fs.mkdirSync("dist/web", { recursive: true }); fs.writeFileSync("dist/web/index.html", "<h1>Built</h1>");'
    });
    const { code, report } = await runVerify(repo);
    const builtIn = stepNamed(report, "Screenshots (built-in)");
    expect(builtIn?.status).toBe("passed");
    expect(builtIn?.detail).toContain("serving dist/web/");
    expect(report.media.map((m) => m.file)).toEqual(["1-home-desktop.png", "2-home-phone.png"]);
    expect(code).toBe(0);
  }, 120_000);
});
