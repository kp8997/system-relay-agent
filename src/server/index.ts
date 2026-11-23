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

function shutdown() {
  void running.close().then(() => {
    process.exit(0);
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
