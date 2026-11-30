import path from "node:path";
import { fileURLToPath } from "node:url";
import { startRelayServer } from "./app.js";
import { loadServerConfig } from "./config.js";
import { createDatabase } from "./db.js";

const baseConfig = loadServerConfig(process.env);
const db = createDatabase(baseConfig.dbPath);
const defaultStaticDir = path.resolve(fileURLToPath(new URL("../web", import.meta.url)));

const running = await startRelayServer({
  config: {
    ...baseConfig,
    staticDir: baseConfig.staticDir ?? defaultStaticDir
  },
  db
});

console.log(
  `Relay server listening on http://${baseConfig.host}:${running.port} (${baseConfig.runtimeMode})`
);
if (baseConfig.runtimeMode === "docker-acp") {
  console.log(
    `Docker sandbox active (image=${baseConfig.sandbox.image}, network=${baseConfig.sandbox.network}, proxy=${baseConfig.sandbox.proxyUrl})`
  );
}

/** How long a deploy waits for running turns before interrupting them (plan 20). */
export const DEFAULT_DRAIN_TIMEOUT_MS = 30_000;

function readDrainTimeoutMs(raw: string | undefined): number {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return DEFAULT_DRAIN_TIMEOUT_MS;
  }
  if (!/^\d+$/.test(trimmed)) {
    console.warn(`Ignoring invalid RELAY_DRAIN_TIMEOUT_MS "${trimmed}"`);
    return DEFAULT_DRAIN_TIMEOUT_MS;
  }
  return Number(trimmed);
}

const drainTimeoutMs = readDrainTimeoutMs(process.env.RELAY_DRAIN_TIMEOUT_MS);
let shuttingDown = false;

// First signal: drain (running turns get up to the timeout, the rest continue after the
// restart), then close. A second signal exits at once.
function shutdown() {
  if (shuttingDown) {
    process.exit(0);
  }
  shuttingDown = true;
  void running
    .drain(drainTimeoutMs)
    .then((result) => {
      console.log(
        `Drained: ${result.finished} turn(s) finished, ${result.interrupted} will continue after the restart`
      );
    })
    .catch((error: unknown) => {
      console.error("Drain failed; closing anyway", error);
    })
    .then(() => running.close())
    .then(() => {
      process.exit(0);
    });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
