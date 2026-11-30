import http from "node:http";
import net, { type AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import {
  DEFAULT_ALLOWED_PROXY_HOSTS,
  DEVELOPER_PROXY_HOSTS,
  resolveProviderEgressHosts,
  parseAllowedProxyHosts,
  ProxyDeniedError,
  validateProxyDestination,
  validateProxyDestinations,
  type LookupAll,
  type ValidatedProxyDestination
} from "./allowlist.js";

export type ConnectTarget = (target: ValidatedProxyDestination) => Duplex | Promise<Duplex>;

export interface ForwardHttpParams {
  target: ValidatedProxyDestination;
  method: string;
  path: string;
  headers: http.OutgoingHttpHeaders;
  req: http.IncomingMessage;
  res: http.ServerResponse;
}

export type ForwardHttp = (params: ForwardHttpParams) => void | Promise<void>;

/** Which sandbox session a request comes from (the proxy URL's `user:password`). */
export interface ProxyIdentity {
  sessionId: string;
  token: string;
}

export type AskHost = (request: ProxyIdentity & { host: string }) => Promise<boolean>;

/** Reads `Proxy-Authorization: Basic base64(sessionId:token)`; anything else is no identity. */
export function parseProxyIdentity(header: string | string[] | undefined): ProxyIdentity | null {
  if (typeof header !== "string") {
    return null;
  }
  const match = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(header.trim());
  if (!match) {
    return null;
  }
  const decoded = Buffer.from(match[1]!, "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  const sessionId = decoded.slice(0, colon);
  const token = decoded.slice(colon + 1);
  if (colon < 0 || !/^[A-Za-z0-9_-]{1,100}$/.test(sessionId) || !/^[A-Za-z0-9]{1,128}$/.test(token)) {
    return null;
  }
  return { sessionId, token };
}

/**
 * Plan 23 B2: asks the relay (over its Unix socket) whether a session may reach a host. Waits
 * while the user decides; any error or timeout is a "no".
 */
export function createRelayHostClient(socketPath: string, timeoutMs: number): AskHost {
  return (request) =>
    new Promise<boolean>((resolve) => {
      const req = http.request(
        {
          socketPath,
          method: "POST",
          path: "/egress/check",
          headers: { "content-type": "application/json" },
          timeout: timeoutMs
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            body += chunk;
          });
          res.on("end", () => {
            try {
              resolve(res.statusCode === 200 && (JSON.parse(body) as { allow?: unknown }).allow === true);
            } catch {
              resolve(false);
            }
          });
          res.on("error", () => resolve(false));
        }
      );
      req.on("timeout", () => req.destroy());
      req.on("error", () => resolve(false));
      req.end(JSON.stringify(request));
    });
}

export interface AllowlistProxyOptions {
  allowedHosts?: ReadonlySet<string> | readonly string[];
  allowedPorts?: ReadonlySet<number> | readonly number[];
  lookupAll?: LookupAll;
  /** Plan 23 B2: hosts outside the list are asked about, for requests that carry an identity. */
  askHost?: AskHost;
  connectTarget?: ConnectTarget;
  forwardHttp?: ForwardHttp;
}

export class ProxyBadRequestError extends Error {
  readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = "ProxyBadRequestError";
  }
}

export const UPSTREAM_DIAL_TIMEOUT_MS = 15_000;

export function defaultConnectTarget(target: ValidatedProxyDestination): Duplex {
  const socket = net.connect({
    host: target.ip,
    port: target.port,
    family: target.family,
    timeout: UPSTREAM_DIAL_TIMEOUT_MS
  });
  const onTimeout = () => {
    socket.destroy(
      new Error(`Upstream dial timed out after ${UPSTREAM_DIAL_TIMEOUT_MS}ms`)
    );
  };
  socket.once("timeout", onTimeout);
  socket.once("connect", () => {
    socket.off("timeout", onTimeout);
    socket.setTimeout(0);
  });
  return socket;
}

export function defaultForwardHttp({
  target,
  method,
  path,
  headers,
  req,
  res
}: ForwardHttpParams): void {
  const upstreamReq = http.request(
    {
      host: target.ip,
      port: target.port,
      family: target.family,
      method,
      path,
      headers,
      timeout: UPSTREAM_DIAL_TIMEOUT_MS
    },
    (upstreamRes) => {
      if (!res.headersSent) {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
      }
      upstreamRes.pipe(res);
    }
  );

  upstreamReq.on("timeout", () => {
    upstreamReq.destroy(
      new Error(`Upstream HTTP request timed out after ${UPSTREAM_DIAL_TIMEOUT_MS}ms`)
    );
  });

  upstreamReq.on("error", () => {
    if (!res.headersSent) {
      sendJsonResponse(res, 502, {
        error: "bad_gateway",
        message: "Upstream HTTP connection failed"
      });
    } else if (!res.destroyed) {
      res.destroy();
    }
  });

  req.on("aborted", () => {
    upstreamReq.destroy();
  });

  req.pipe(upstreamReq);
}

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "upgrade"
]);

function sendJsonResponse(
  res: http.ServerResponse,
  statusCode: number,
  payload: Record<string, string>
): void {
  if (res.headersSent || res.destroyed) {
    return;
  }
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "content-type": "application/json",
    "content-length": String(Buffer.byteLength(body)),
    connection: "close"
  });
  res.end(body);
}

function rejectIpLiteralOrBadAuthority(
  ipCandidate: string,
  authority: string,
  badRequestMessage: string
): never {
  if (net.isIP(ipCandidate) !== 0) {
    throw new ProxyDeniedError(`Target host is a raw IP literal: "${authority}"`);
  }
  throw new ProxyBadRequestError(badRequestMessage);
}

function parseAuthority(
  rawAuthority: string,
  defaultPort: number | null
): { host: string; port: number } {
  const authority = rawAuthority.trim();
  if (!authority) {
    throw new ProxyBadRequestError("Missing authority");
  }

  const bracketMatch = /^\[([^\]]+)\](?::(.*))?$/.exec(authority);
  if (bracketMatch) {
    const innerHost = (bracketMatch[1] ?? "").toLowerCase();
    const portPart = bracketMatch[2];
    if (!innerHost) {
      throw new ProxyBadRequestError(`Invalid authority: "${authority}"`);
    }
    if (portPart === undefined) {
      if (defaultPort !== null) {
        return { host: `[${innerHost}]`, port: defaultPort };
      }
      rejectIpLiteralOrBadAuthority(
        innerHost,
        authority,
        `Missing port in authority: "${authority}"`
      );
    }
    if (!/^\d+$/.test(portPart)) {
      throw new ProxyBadRequestError(`Invalid port in authority: "${authority}"`);
    }
    return { host: `[${innerHost}]`, port: Number(portPart) };
  }

  const parts = authority.split(":");
  if (parts.length > 2) {
    if (defaultPort !== null && net.isIP(authority) !== 0) {
      return { host: authority.toLowerCase(), port: defaultPort };
    }
    rejectIpLiteralOrBadAuthority(authority, authority, `Malformed authority: "${authority}"`);
  }

  if (parts.length === 1) {
    if (defaultPort !== null) {
      return { host: authority.toLowerCase(), port: defaultPort };
    }
    rejectIpLiteralOrBadAuthority(authority, authority, `Missing port in authority: "${authority}"`);
  }

  const host = (parts[0] ?? "").toLowerCase();
  const portPart = parts[1] ?? "";
  if (!host || !/^\d+$/.test(portPart)) {
    throw new ProxyBadRequestError(`Invalid authority: "${authority}"`);
  }

  return { host, port: Number(portPart) };
}

function parseHttpProxyTarget(
  rawUrl: string | undefined,
  rawHostHeader: string | string[] | undefined
): { host: string; port: number; path: string; hostHeaderValue: string } {
  if (!rawUrl || rawUrl.startsWith("/")) {
    throw new ProxyBadRequestError("Expected an absolute http:// proxy URL");
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ProxyBadRequestError(`Invalid proxy request URL: "${rawUrl}"`);
  }

  if (parsed.protocol !== "http:") {
    throw new ProxyDeniedError(`Unsupported proxy URL protocol: "${parsed.protocol}"`);
  }

  if (parsed.username || parsed.password) {
    throw new ProxyDeniedError("Userinfo in proxy URL is not allowed");
  }

  const port = parsed.port ? Number(parsed.port) : 80;

  if (Array.isArray(rawHostHeader)) {
    throw new ProxyBadRequestError("Multiple Host headers are not allowed");
  }

  if (rawHostHeader && rawHostHeader.trim()) {
    const headerTarget = parseAuthority(rawHostHeader, 80);
    if (headerTarget.host !== parsed.hostname.toLowerCase() || headerTarget.port !== port) {
      throw new ProxyDeniedError("Host header does not match proxy URL authority");
    }
  }

  return {
    host: parsed.hostname,
    port,
    path: `${parsed.pathname}${parsed.search}`,
    hostHeaderValue: rawHostHeader?.trim() || parsed.host
  };
}

function buildForwardHeaders(
  incomingHeaders: http.IncomingHttpHeaders,
  hostHeaderValue: string
): http.OutgoingHttpHeaders {
  const headersToStrip = new Set(HOP_BY_HOP_HEADERS);
  const connectionHeader = incomingHeaders.connection;
  if (typeof connectionHeader === "string") {
    for (const token of connectionHeader.split(",")) {
      const normalized = token.trim().toLowerCase();
      if (normalized && normalized !== "host" && normalized !== "content-length") {
        headersToStrip.add(normalized);
      }
    }
  }

  const outgoing: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(incomingHeaders)) {
    if (value !== undefined && !headersToStrip.has(key.toLowerCase())) {
      outgoing[key] = value;
    }
  }
  outgoing.host = hostHeaderValue;
  return outgoing;
}

interface MappedProxyError {
  statusCode: 400 | 403 | 502;
  statusText: string;
  errorCode: "bad_request" | "forbidden" | "bad_gateway";
  message: string;
}

function mapProxyError(error: unknown, fallbackMessage: string): MappedProxyError {
  if (error instanceof ProxyDeniedError) {
    return {
      statusCode: 403,
      statusText: "403 Forbidden",
      errorCode: "forbidden",
      message: error.message
    };
  }
  if (error instanceof ProxyBadRequestError) {
    return {
      statusCode: 400,
      statusText: "400 Bad Request",
      errorCode: "bad_request",
      message: error.message
    };
  }
  return {
    statusCode: 502,
    statusText: "502 Bad Gateway",
    errorCode: "bad_gateway",
    message: fallbackMessage
  };
}

function closeSocketWithHttpError(socket: Duplex, statusText: string): void {
  if (socket.destroyed) {
    return;
  }
  if (socket.writable) {
    socket.end(`HTTP/1.1 ${statusText}\r\nConnection: close\r\n\r\n`, () => {
      if (!socket.destroyed) {
        socket.destroy();
      }
    });
    return;
  }
  socket.destroy();
}

async function waitForSocketConnection(
  upstreamSocket: Duplex,
  clientSocket: Duplex
): Promise<void> {
  const connecting = (upstreamSocket as { connecting?: boolean }).connecting === true;
  if (!connecting) {
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(dialTimer);
      upstreamSocket.off("connect", onConnect);
      upstreamSocket.off("error", onError);
      clientSocket.off("close", onClientClose);
    };
    const onConnect = () => {
      cleanup();
      resolve();
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClientClose = () => {
      cleanup();
      if (!upstreamSocket.destroyed) {
        upstreamSocket.destroy();
      }
      reject(new Error("Client closed before upstream connect completed"));
    };
    const dialTimer = setTimeout(() => {
      cleanup();
      if (!upstreamSocket.destroyed) {
        upstreamSocket.destroy();
      }
      reject(new Error(`Upstream dial timed out after ${UPSTREAM_DIAL_TIMEOUT_MS}ms`));
    }, UPSTREAM_DIAL_TIMEOUT_MS);
    dialTimer.unref();

    upstreamSocket.once("connect", onConnect);
    upstreamSocket.once("error", onError);
    clientSocket.once("close", onClientClose);
  });
}

function pipeTunnelBidirectionally(clientSocket: Duplex, upstreamSocket: Duplex): void {
  const teardown = () => {
    if (!clientSocket.destroyed) {
      clientSocket.destroy();
    }
    if (!upstreamSocket.destroyed) {
      upstreamSocket.destroy();
    }
  };

  clientSocket.on("error", teardown);
  upstreamSocket.on("error", teardown);
  clientSocket.on("close", () => {
    if (!upstreamSocket.destroyed) {
      upstreamSocket.destroy();
    }
  });
  upstreamSocket.on("close", () => {
    if (!clientSocket.destroyed) {
      clientSocket.destroy();
    }
  });

  upstreamSocket.pipe(clientSocket);
  clientSocket.pipe(upstreamSocket);
}

function isReachabilityError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENETUNREACH" || code === "EHOSTUNREACH";
}

export interface AllowlistProxyHandlers {
  handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void>;
  handleConnect(req: http.IncomingMessage, clientSocket: Duplex, head: Buffer): Promise<void>;
}

/** Creates pure HTTP request and HTTPS CONNECT handlers for the allowlist proxy. */
export function createAllowlistProxyHandlers(
  options: AllowlistProxyOptions = {}
): AllowlistProxyHandlers {
  const connectTarget = options.connectTarget ?? defaultConnectTarget;
  const forwardHttp = options.forwardHttp ?? defaultForwardHttp;

  function askHostFor(req: http.IncomingMessage): ((host: string) => Promise<boolean>) | undefined {
    const identity = options.askHost ? parseProxyIdentity(req.headers["proxy-authorization"]) : null;
    return identity && options.askHost
      ? (host) => options.askHost!({ ...identity, host })
      : undefined;
  }

  async function dialFirstReachableTarget(
    targets: readonly ValidatedProxyDestination[],
    clientSocket: Duplex
  ): Promise<Duplex> {
    let lastError: unknown;
    for (let i = 0; i < targets.length; i += 1) {
      const candidate = targets[i]!;
      try {
        const socket = await connectTarget(candidate);
        try {
          await waitForSocketConnection(socket, clientSocket);
          return socket;
        } catch (err) {
          if (!socket.destroyed) {
            socket.destroy();
          }
          throw err;
        }
      } catch (error) {
        lastError = error;
        const hasMoreCandidates = i < targets.length - 1;
        if (!hasMoreCandidates || !isReachabilityError(error) || clientSocket.destroyed) {
          throw error;
        }
      }
    }
    throw lastError ?? new Error("No validated target addresses available");
  }

  async function handleConnect(
    req: http.IncomingMessage,
    clientSocket: Duplex,
    head: Buffer
  ): Promise<void> {
    clientSocket.on("error", () => {
      if (!clientSocket.destroyed) {
        clientSocket.destroy();
      }
    });

    let targets: ValidatedProxyDestination[];
    try {
      const { host, port } = parseAuthority(req.url ?? "", null);
      const connectAllowedPorts = options.allowedPorts
        ? [...options.allowedPorts].filter((allowedPort) => allowedPort === 443)
        : [443];
      targets = await validateProxyDestinations({
        host,
        port,
        allowedHosts: options.allowedHosts,
        allowedPorts: connectAllowedPorts,
        lookupAll: options.lookupAll,
        askHost: askHostFor(req)
      });
    } catch (error) {
      const mapped = mapProxyError(error, "Failed to resolve proxy target");
      closeSocketWithHttpError(clientSocket, mapped.statusText);
      return;
    }

    if (clientSocket.destroyed) {
      return;
    }

    let upstreamSocket: Duplex;
    try {
      upstreamSocket = await dialFirstReachableTarget(targets, clientSocket);
    } catch {
      closeSocketWithHttpError(clientSocket, "502 Bad Gateway");
      return;
    }

    if (clientSocket.destroyed) {
      if (!upstreamSocket.destroyed) {
        upstreamSocket.destroy();
      }
      return;
    }

    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length > 0) {
      upstreamSocket.write(head);
    }
    pipeTunnelBidirectionally(clientSocket, upstreamSocket);
  }

  async function handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    let parsedTarget: { host: string; port: number; path: string; hostHeaderValue: string };
    let target: ValidatedProxyDestination;

    try {
      parsedTarget = parseHttpProxyTarget(req.url, req.headers.host);
      target = await validateProxyDestination({
        host: parsedTarget.host,
        port: parsedTarget.port,
        allowedHosts: options.allowedHosts,
        allowedPorts: options.allowedPorts,
        lookupAll: options.lookupAll,
        askHost: askHostFor(req)
      });
    } catch (error) {
      const mapped = mapProxyError(error, "Failed to resolve proxy target");
      sendJsonResponse(res, mapped.statusCode, {
        error: mapped.errorCode,
        message: mapped.message
      });
      return;
    }

    if (res.destroyed || req.destroyed) {
      return;
    }

    const headers = buildForwardHeaders(req.headers, parsedTarget.hostHeaderValue);
    try {
      await forwardHttp({
        target,
        method: req.method ?? "GET",
        path: parsedTarget.path,
        headers,
        req,
        res
      });
    } catch {
      sendJsonResponse(res, 502, {
        error: "bad_gateway",
        message: "Failed to forward proxy request"
      });
    }
  }

  return {
    handleRequest,
    handleConnect
  };
}

/** Creates an unstarted Node HTTP/CONNECT forward proxy enforcing the outbound allowlist. */
export function createAllowlistProxyServer(options: AllowlistProxyOptions = {}): http.Server {
  const { handleRequest, handleConnect } = createAllowlistProxyHandlers(options);
  const server = http.createServer((req, res) => {
    void handleRequest(req, res);
  });

  server.on("connect", (req, clientSocket, head) => {
    void handleConnect(req, clientSocket, head);
  });

  return server;
}

export interface ProxyConfig {
  host: string;
  port: number;
  allowedHosts: readonly string[];
  /**
   * Second listener for verification jobs only: the normal allowlist plus package registries
   * (VERIFY_PROXY_PORT, VERIFY_ALLOWED_HOSTS). Agent sessions never get this port.
   */
  verify: { port: number; allowedHosts: readonly string[] } | null;
  /** Plan 23 B2: the relay's Unix socket for host prompts (PROXY_RELAY_SOCKET); null = off. */
  relaySocket: string | null;
}

export const DEFAULT_VERIFY_ALLOWED_HOSTS: readonly string[] = ["registry.npmjs.org"];

function parseProxyPort(rawPort: string | undefined): number {
  const trimmed = rawPort?.trim();
  if (!trimmed) {
    return 3128;
  }
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid PROXY_PORT value: "${rawPort}"`);
  }
  return parsed;
}

/** Loads proxy host, port, and allowlist overrides from environment variables. */
export function loadProxyConfig(env: NodeJS.ProcessEnv = process.env): ProxyConfig {
  const host = env.PROXY_HOST?.trim() || "127.0.0.1";
  const port = parseProxyPort(env.PROXY_PORT);

  const rawAllowedHosts = env.ALLOWED_PROXY_HOSTS;
  // Per-provider egress: union of the enabled providers' hosts (default: agy only).
  const providerIds = (env.PROXY_PROVIDERS ?? "agy").split(",").filter((id) => id.trim());
  let allowedHosts: readonly string[] =
    providerIds.length > 0 ? resolveProviderEgressHosts(providerIds) : [...DEFAULT_ALLOWED_PROXY_HOSTS];
  if (rawAllowedHosts !== undefined && rawAllowedHosts.trim() !== "") {
    const parsedHosts = parseAllowedProxyHosts(rawAllowedHosts);
    if (parsedHosts.length === 0) {
      throw new Error("ALLOWED_PROXY_HOSTS must include at least one valid hostname");
    }
    allowedHosts = parsedHosts;
  }

  // Plan 23: registries, toolchains and docs for any language (PROXY_DEVELOPER_HOSTS=off drops them).
  if (env.PROXY_DEVELOPER_HOSTS?.trim().toLowerCase() !== "off") {
    allowedHosts = Array.from(new Set([...allowedHosts, ...DEVELOPER_PROXY_HOSTS]));
  }

  const rawExtraHosts = env.EXTRA_ALLOWED_PROXY_HOSTS;
  if (rawExtraHosts !== undefined && rawExtraHosts.trim() !== "") {
    const parsedExtraHosts = parseAllowedProxyHosts(rawExtraHosts);
    if (parsedExtraHosts.length === 0) {
      throw new Error("EXTRA_ALLOWED_PROXY_HOSTS must include at least one valid hostname");
    }
    allowedHosts = Array.from(new Set([...allowedHosts, ...parsedExtraHosts]));
  }

  let verify: ProxyConfig["verify"] = null;
  const rawVerifyPort = env.VERIFY_PROXY_PORT?.trim();
  if (rawVerifyPort) {
    const verifyPort = parseProxyPort(rawVerifyPort);
    if (verifyPort === port) {
      throw new Error("VERIFY_PROXY_PORT must differ from PROXY_PORT");
    }
    const extra = env.VERIFY_ALLOWED_HOSTS?.trim()
      ? parseAllowedProxyHosts(env.VERIFY_ALLOWED_HOSTS)
      : [...DEFAULT_VERIFY_ALLOWED_HOSTS];
    verify = { port: verifyPort, allowedHosts: Array.from(new Set([...allowedHosts, ...extra])) };
  }

  return {
    host,
    port,
    allowedHosts,
    verify,
    relaySocket: env.PROXY_RELAY_SOCKET?.trim() || null
  };
}

export interface StartAllowlistProxyServerOptions extends AllowlistProxyOptions {
  host?: string;
  port?: number;
}

export interface RunningAllowlistProxyServer {
  server: http.Server;
  host: string;
  port: number;
  close(): Promise<void>;
}

/** Starts an allowlist proxy server on a TCP host and port. */
export async function startAllowlistProxyServer(
  options: StartAllowlistProxyServerOptions = {}
): Promise<RunningAllowlistProxyServer> {
  const server = createAllowlistProxyServer(options);
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 3128;

  return await new Promise<RunningAllowlistProxyServer>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      reject(err);
    };

    const onListening = () => {
      server.off("error", onError);
      const address = server.address();
      const boundPort =
        address && typeof address !== "string" ? (address as AddressInfo).port : 0;

      resolve({
        server,
        host,
        port: boundPort,
        close: () =>
          new Promise<void>((resolveClose) => {
            server.close(() => {
              resolveClose();
            });
            server.closeAllConnections?.();
          })
      });
    };

    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}
