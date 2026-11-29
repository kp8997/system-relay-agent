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

// Verification jobs only (package registries allowed); agent sessions use the port above.
const verifyRunning = config.verify
  ? await startAllowlistProxyServer({
      host: config.host,
      port: config.verify.port,
      allowedHosts: config.verify.allowedHosts
    })
  : null;
if (verifyRunning && config.verify) {
  console.log(
    `Verification proxy listening on http://${verifyRunning.host}:${verifyRunning.port} (hosts: ${config.verify.allowedHosts.join(", ")})`
  );
}

let shuttingDown = false;

function shutdown(): void {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  void Promise.all([running.close(), verifyRunning?.close()]).then(() => {
    process.exit(0);
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
