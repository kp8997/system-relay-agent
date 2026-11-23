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

function shutdown() {
  void running.close().then(() => {
    process.exit(0);
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
