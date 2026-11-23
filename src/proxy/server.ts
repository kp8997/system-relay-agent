import http from "node:http";
import net, { type AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import {
  DEFAULT_ALLOWED_PROXY_HOSTS,
  parseAllowedProxyHosts,
  ProxyDeniedError,
  validateProxyDestination,
  type LookupAll,
  type ValidatedProxyDestination
} from "./allowlist.js";

export interface ConnectTargetParams {
  host: string;
  port: number;
  family: 4 | 6;
  hostname: string;
}

export type ConnectTarget = (params: ConnectTargetParams) => Duplex | Promise<Duplex>;

export interface ForwardHttpParams {
  target: ValidatedProxyDestination;
  method: string;
  path: string;
  headers: http.OutgoingHttpHeaders;
  req: http.IncomingMessage;
  res: http.ServerResponse;
}

export type ForwardHttp = (params: ForwardHttpParams) => void | Promise<void>;

export interface AllowlistProxyOptions {
  allowedHosts?: ReadonlySet<string> | readonly string[];
  allowedPorts?: ReadonlySet<number> | readonly number[];
  lookupAll?: LookupAll;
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

export function defaultConnectTarget(params: ConnectTargetParams): Duplex {
  return net.connect({
    host: params.host,
    port: params.port,
    family: params.family
  });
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
      headers
    },
    (upstreamRes) => {
      if (!res.headersSent) {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
      }
      upstreamRes.pipe(res);
    }
  );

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

function parseHostHeader(rawHostHeader: string): { host: string; port: number | null } {
  const value = rawHostHeader.trim();
  const bracketMatch = /^\[([^\]]+)\](?::(.*))?$/.exec(value);
  if (bracketMatch) {
    const portPart = bracketMatch[2];
    if (portPart !== undefined) {
      if (!/^\d+$/.test(portPart)) {
        throw new ProxyBadRequestError(`Invalid port in Host header: "${rawHostHeader}"`);
      }
      return {
        host: `[${(bracketMatch[1] ?? "").toLowerCase()}]`,
        port: Number(portPart)
      };
    }
    return {
      host: `[${(bracketMatch[1] ?? "").toLowerCase()}]`,
      port: null
    };
  }

  const parts = value.split(":");
  if (parts.length > 2) {
    return { host: value.toLowerCase(), port: null };
  }
  if (parts.length === 2) {
    const portPart = parts[1] ?? "";
    if (!/^\d+$/.test(portPart)) {
      throw new ProxyBadRequestError(`Invalid port in Host header: "${rawHostHeader}"`);
    }
    return {
      host: (parts[0] ?? "").toLowerCase(),
      port: Number(portPart)
    };
  }
  return { host: value.toLowerCase(), port: null };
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
    const headerTarget = parseHostHeader(rawHostHeader);
    const headerPort = headerTarget.port ?? 80;
    if (headerTarget.host !== parsed.hostname.toLowerCase() || headerPort !== port) {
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

function parseConnectAuthority(rawAuthority: string): { host: string; port: number } {
  const authority = rawAuthority.trim();
  if (!authority) {
    throw new ProxyBadRequestError("Missing CONNECT authority");
  }

  const bracketMatch = /^\[([^\]]+)\](?::(.+))?$/.exec(authority);
  if (bracketMatch) {
    const host = bracketMatch[1] ?? "";
    const portPart = bracketMatch[2];
    if (!portPart) {
      rejectIpLiteralOrBadAuthority(
        host,
        authority,
        `Missing port in CONNECT authority: "${authority}"`
      );
    }
    if (!/^\d+$/.test(portPart)) {
      throw new ProxyBadRequestError(`Invalid port in CONNECT authority: "${authority}"`);
    }
    return { host: `[${host}]`, port: Number(portPart) };
  }

  const parts = authority.split(":");
  if (parts.length > 2) {
    rejectIpLiteralOrBadAuthority(
      authority,
      authority,
      `Malformed CONNECT authority: "${authority}"`
    );
  }

  if (parts.length === 1) {
    rejectIpLiteralOrBadAuthority(
      authority,
      authority,
      `Missing port in CONNECT authority: "${authority}"`
    );
  }

  const host = parts[0] ?? "";
  const portPart = parts[1] ?? "";
  if (!host || !/^\d+$/.test(portPart)) {
    throw new ProxyBadRequestError(`Malformed CONNECT authority: "${authority}"`);
  }

  return { host, port: Number(portPart) };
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

    let target: ValidatedProxyDestination;
    try {
      const { host, port } = parseConnectAuthority(req.url ?? "");
      target = await validateProxyDestination({
        host,
        port,
        allowedHosts: options.allowedHosts,
        allowedPorts: options.allowedPorts,
        lookupAll: options.lookupAll
      });
    } catch (error) {
      if (error instanceof ProxyDeniedError) {
        closeSocketWithHttpError(clientSocket, "403 Forbidden");
      } else if (error instanceof ProxyBadRequestError) {
        closeSocketWithHttpError(clientSocket, "400 Bad Request");
      } else {
        closeSocketWithHttpError(clientSocket, "502 Bad Gateway");
      }
      return;
    }

    if (clientSocket.destroyed) {
      return;
    }

    let upstreamSocket: Duplex;
    try {
      upstreamSocket = await connectTarget({
        host: target.ip,
        port: target.port,
        family: target.family,
        hostname: target.hostname
      });
      await waitForSocketConnection(upstreamSocket, clientSocket);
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
        lookupAll: options.lookupAll
      });
    } catch (error) {
      if (error instanceof ProxyDeniedError) {
        sendJsonResponse(res, 403, { error: "forbidden", message: error.message });
      } else if (error instanceof ProxyBadRequestError) {
        sendJsonResponse(res, 400, { error: "bad_request", message: error.message });
      } else {
        sendJsonResponse(res, 502, {
          error: "bad_gateway",
          message: "Failed to resolve proxy target"
        });
      }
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
}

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
  let allowedHosts: readonly string[] = [...DEFAULT_ALLOWED_PROXY_HOSTS];
  if (rawAllowedHosts !== undefined && rawAllowedHosts.trim() !== "") {
    const parsedHosts = parseAllowedProxyHosts(rawAllowedHosts);
    if (parsedHosts.length === 0) {
      throw new Error("ALLOWED_PROXY_HOSTS must include at least one valid hostname");
    }
    allowedHosts = parsedHosts;
  }

  return {
    host,
    port,
    allowedHosts
  };
}

export interface StartAllowlistProxyServerOptions extends AllowlistProxyOptions {
  host?: string;
  port?: number;
  socketPath?: string;
}

export interface RunningAllowlistProxyServer {
  server: http.Server;
  host: string;
  port: number;
  socketPath?: string;
  close(): Promise<void>;
}

/** Starts an allowlist proxy server on a TCP port or Unix domain socket. */
export async function startAllowlistProxyServer(
  options: StartAllowlistProxyServerOptions = {}
): Promise<RunningAllowlistProxyServer> {
  const server = createAllowlistProxyServer(options);
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 3128;
  const socketPath = options.socketPath;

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
        host: socketPath ? "unix" : host,
        port: boundPort,
        ...(socketPath ? { socketPath } : {}),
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

    if (socketPath) {
      server.listen(socketPath);
    } else {
      server.listen(port, host);
    }
  });
}
