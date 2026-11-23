import { loadProxyConfig, startAllowlistProxyServer } from "./server.js";

const config = loadProxyConfig(process.env);
const running = await startAllowlistProxyServer({
  host: config.host,
  port: config.port,
  allowedHosts: config.allowedHosts
});

console.log(
  `Outbound allowlist proxy listening on http://${running.host}:${running.port} (hosts: ${config.allowedHosts.join(", ")})`
);

let shuttingDown = false;

function shutdown(): void {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  void running.close().then(() => {
    process.exit(0);
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
