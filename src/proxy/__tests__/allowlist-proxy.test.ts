import http from "node:http";
import { Duplex, PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_ALLOWED_PROXY_HOSTS,
  DEVELOPER_PROXY_HOSTS,
  isAllowedHost,
  isBlockedIpAddress,
  parseAllowedProxyHosts,
  ProxyDeniedError,
  validateProxyDestination
} from "../allowlist.js";
import {
  createAllowlistProxyServer,
  createRelayHostClient,
  loadProxyConfig,
  parseProxyIdentity,
  startAllowlistProxyServer
} from "../server.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

class MemorySocket extends Duplex {
  remoteAddress = "127.0.0.1";

  constructor(
    private readonly source: PassThrough,
    private readonly sink: PassThrough
  ) {
    super({ allowHalfOpen: true });
    this.source.on("data", (chunk: Buffer) => {
      if (!this.push(chunk)) {
        this.source.pause();
      }
    });
    this.source.on("end", () => {
      this.push(null);
    });
    this.source.on("error", (err) => {
      this.destroy(err);
    });
  }

  override _read(): void {
    this.source.resume();
  }

  override _write(chunk: Buffer, encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.sink.write(chunk, encoding, callback);
  }

  override _final(callback: (error?: Error | null) => void): void {
    this.sink.end(callback);
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    this.source.destroy();
    this.sink.destroy();
    callback(error);
  }

  setTimeout(): this {
    return this;
  }

  setNoDelay(): this {
    return this;
  }

  setKeepAlive(): this {
    return this;
  }
}

function createSocketPair(): [MemorySocket, MemorySocket] {
  const clientToServer = new PassThrough();
  const serverToClient = new PassThrough();
  return [
    new MemorySocket(serverToClient, clientToServer),
    new MemorySocket(clientToServer, serverToClient)
  ];
}

function createEchoUpstream(): Duplex {
  return new Duplex({
    read() {},
    write(chunk, _encoding, callback) {
      this.push(Buffer.from(`echo:${Buffer.from(chunk).toString("utf8")}`));
      callback();
    },
    final(callback) {
      this.push(null);
      callback();
    }
  });
}

async function readUntil(
  stream: Duplex,
  predicate: (accumulated: string) => boolean
): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    let buffer = "";
    const cleanup = () => {
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("error", onError);
      stream.off("close", onClose);
    };
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      if (predicate(buffer)) {
        cleanup();
        resolve(buffer);
      }
    };
    const onEnd = () => {
      cleanup();
      resolve(buffer);
    };
    const onClose = () => {
      cleanup();
      resolve(buffer);
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("close", onClose);
    stream.on("error", onError);
  });
}

describe("OutboundAllowlistProxy allowlist and IP guard", () => {
  it("allows default Google Gemini/OAuth hostnames and returns the pinned DNS IP", async () => {
    const expectedHosts = [
      "generativelanguage.googleapis.com",
      "oauth2.googleapis.com",
      "accounts.google.com",
      "cloudcode-pa.googleapis.com",
      "daily-cloudcode-pa.googleapis.com",
      "www.googleapis.com",
      "cloudaicompanion.googleapis.com",
      "aiplatform.googleapis.com",
      "serviceusage.googleapis.com",
      "cloudresourcemanager.googleapis.com",
      "people.googleapis.com"
    ];

    expect([...DEFAULT_ALLOWED_PROXY_HOSTS]).toEqual(expectedHosts);

    for (const host of expectedHosts) {
      const lookupAll = vi.fn(async () => [{ address: "142.250.0.1", family: 4 }]);
      const result = await validateProxyDestination({
        host: host.toUpperCase(),
        port: 443,
        lookupAll
      });

      expect(lookupAll).toHaveBeenCalledWith(host);
      expect(result).toEqual({
        hostname: host,
        ip: "142.250.0.1",
        family: 4,
        port: 443
      });
    }
  });

  it("rejects non-allowlisted hostnames, suffix spoofs, and raw IP literals before DNS lookup", async () => {
    const lookupAll = vi.fn(async () => [{ address: "142.250.0.1", family: 4 }]);

    const rejectedHosts = [
      "example.com",
      "googleapis.com.evil.com",
      "accounts.google.com.evil.com",
      "evil-accounts.google.com",
      "127.0.0.1",
      "142.250.0.1",
      "::1",
      "[::1]",
      ""
    ];

    for (const host of rejectedHosts) {
      await expect(
        validateProxyDestination({
          host,
          port: 443,
          lookupAll
        })
      ).rejects.toBeInstanceOf(ProxyDeniedError);
    }

    // Even if an IP literal were explicitly placed into allowedHosts, raw IP targets are still rejected.
    await expect(
      validateProxyDestination({
        host: "142.250.0.1",
        port: 443,
        allowedHosts: ["142.250.0.1"],
        lookupAll
      })
    ).rejects.toBeInstanceOf(ProxyDeniedError);

    expect(lookupAll).not.toHaveBeenCalled();
  });

  it("blocks private, loopback, link-local, CGNAT, multicast, reserved, and test IPv4 CIDRs while allowing public IPs", () => {
    const blockedIpv4 = [
      "0.0.0.0",
      "0.1.2.3",
      "10.0.0.5",
      "10.255.255.254",
      "127.0.0.1",
      "127.255.0.1",
      "100.64.0.10",
      "100.127.255.254",
      "169.254.0.1",
      "169.254.169.254",
      "172.16.0.2",
      "172.31.255.254",
      "192.0.0.1",
      "192.0.2.1",
      "192.168.1.1",
      "198.18.0.1",
      "198.19.255.254",
      "198.51.100.1",
      "203.0.113.1",
      "224.0.0.1",
      "239.255.255.255",
      "240.0.0.0",
      "255.255.255.255"
    ];

    for (const ip of blockedIpv4) {
      expect(isBlockedIpAddress(ip), `expected ${ip} to be blocked`).toBe(true);
    }

    const allowedPublicIpv4 = [
      "1.1.1.1",
      "8.8.8.8",
      "100.63.255.255",
      "100.128.0.0",
      "142.250.0.1",
      "172.15.255.255",
      "172.32.0.0",
      "172.217.0.1",
      "198.17.255.255",
      "198.20.0.0"
    ];

    for (const ip of allowedPublicIpv4) {
      expect(isBlockedIpAddress(ip), `expected ${ip} to be allowed`).toBe(false);
    }
  });

  it("rejects empty DNS responses and multi-record DNS responses if any resolved IP is blocked", async () => {
    await expect(
      validateProxyDestination({
        host: "generativelanguage.googleapis.com",
        port: 443,
        lookupAll: async () => []
      })
    ).rejects.toBeInstanceOf(ProxyDeniedError);

    await expect(
      validateProxyDestination({
        host: "generativelanguage.googleapis.com",
        port: 443,
        lookupAll: async () => [
          { address: "142.250.0.1", family: 4 },
          { address: "100.64.0.10", family: 4 }
        ]
      })
    ).rejects.toBeInstanceOf(ProxyDeniedError);
  });

  it("validates all DNS records and prefers IPv4 when lookupAll returns [AAAA, A]", async () => {
    const preferred = await validateProxyDestination({
      host: "generativelanguage.googleapis.com",
      port: 443,
      lookupAll: async () => [
        { address: "2607:f8b0:4005:80b::200e", family: 6 },
        { address: "142.250.0.1", family: 4 }
      ]
    });
    expect(preferred).toEqual({
      hostname: "generativelanguage.googleapis.com",
      ip: "142.250.0.1",
      family: 4,
      port: 443
    });

    await expect(
      validateProxyDestination({
        host: "generativelanguage.googleapis.com",
        port: 443,
        lookupAll: async () => [
          { address: "fc00::1", family: 6 },
          { address: "142.250.0.1", family: 4 }
        ]
      })
    ).rejects.toBeInstanceOf(ProxyDeniedError);
  });

  it("blocks unspecified, loopback, unique-local, link-local, multicast, and IPv4-mapped local/private IPv6 addresses", () => {
    const blockedIpv6 = [
      "::",
      "0:0:0:0:0:0:0:0",
      "::1",
      "0:0:0:0:0:0:0:1",
      "fc00::1",
      "fd12:3456:789a::1",
      "fe80::1",
      "febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
      "fe80::1%eth0",
      "ff02::1",
      "ff00::1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:10.0.0.5",
      "::ffff:0a00:0005",
      "::ffff:169.254.169.254",
      "::ffff:172.16.0.2",
      "::ffff:192.168.1.1",
      "::ffff:100.64.0.10",
      "0:0:0:0:0:ffff:7f00:1",
      // NAT64 (64:ff9b::/96 and 64:ff9b:1::/48, including embedded IPv4)
      "64:ff9b::127.0.0.1",
      "64:ff9b::7f00:1",
      "64:ff9b::10.0.0.1",
      "64:ff9b::8.8.8.8",
      "64:ff9b:1::1",
      "64:ff9b:1::127.0.0.1",
      "64:ff9b:1:ffff::1",
      // 6to4 (2002::/16)
      "2002:7f00:1::1",
      "2002:0808:0808::1",
      // Teredo (2001:0000::/32)
      "2001::1",
      "2001:0:4136:e378:8000:63bf:3fff:fdd2",
      // Discard-Only (100::/64) and Documentation (2001:db8::/32)
      "100::1",
      "100::ffff",
      "2001:db8::1",
      "2001:db8:abcd::1",
      "not-an-ip"
    ];

    for (const ip of blockedIpv6) {
      expect(isBlockedIpAddress(ip), `expected ${ip} to be blocked`).toBe(true);
    }

    const allowedPublicIpv6 = [
      "2607:f8b0:4005:80b::200e",
      "2001:4860:4860::8888",
      "::ffff:142.250.0.1",
      "::ffff:8efa:0001"
    ];

    for (const ip of allowedPublicIpv6) {
      expect(isBlockedIpAddress(ip), `expected ${ip} to be allowed`).toBe(false);
    }
  });

  it("enforces configurable allowedPorts (default 80 and 443) and custom allowedHosts", async () => {
    const lookupAll = vi.fn(async () => [{ address: "2607:f8b0:4005:80b::200e", family: 6 }]);

    const allowedHttp = await validateProxyDestination({
      host: "oauth2.googleapis.com",
      port: 80,
      lookupAll
    });
    expect(allowedHttp).toEqual({
      hostname: "oauth2.googleapis.com",
      ip: "2607:f8b0:4005:80b::200e",
      family: 6,
      port: 80
    });

    for (const badPort of [22, 8080, 0, -1, 65536, 443.5]) {
      await expect(
        validateProxyDestination({
          host: "oauth2.googleapis.com",
          port: badPort,
          lookupAll
        })
      ).rejects.toBeInstanceOf(ProxyDeniedError);
    }

    const customHosts = parseAllowedProxyHosts(" custom.googleapis.com , , AUTH.GOOGLE.COM ");
    expect([...customHosts]).toEqual(["custom.googleapis.com", "auth.google.com"]);

    const allowedCustom = await validateProxyDestination({
      host: "custom.googleapis.com",
      port: 8443,
      allowedHosts: customHosts,
      allowedPorts: [8443],
      lookupAll: async () => [{ address: "142.250.0.1", family: 4 }]
    });
    expect(allowedCustom.port).toBe(8443);

    await expect(
      validateProxyDestination({
        host: "generativelanguage.googleapis.com",
        port: 443,
        allowedHosts: customHosts,
        lookupAll
      })
    ).rejects.toBeInstanceOf(ProxyDeniedError);
  });
});

describe("OutboundAllowlistProxy HTTPS CONNECT tunnel", () => {
  it("establishes a bidirectional tunnel to the pinned IP for allowlisted Google hostnames", async () => {
    const lookupAll = vi.fn(async () => [{ address: "142.250.0.10", family: 4 }]);
    const connectTarget = vi.fn(() => createEchoUpstream());
    const server = createAllowlistProxyServer({ lookupAll, connectTarget });

    const [clientSocket, serverSocket] = createSocketPair();
    server.emit("connection", serverSocket);

    const handshakePromise = readUntil(clientSocket, (text) => text.includes("\r\n\r\n"));
    clientSocket.write(
      "CONNECT generativelanguage.googleapis.com:443 HTTP/1.1\r\nHost: generativelanguage.googleapis.com:443\r\n\r\ninitial-head"
    );

    const initialOutput = await handshakePromise;
    expect(initialOutput.startsWith("HTTP/1.1 200 Connection Established\r\n\r\n")).toBe(true);
    expect(lookupAll).toHaveBeenCalledWith("generativelanguage.googleapis.com");
    expect(connectTarget).toHaveBeenCalledWith({
      hostname: "generativelanguage.googleapis.com",
      ip: "142.250.0.10",
      family: 4,
      port: 443
    });

    const echoPromise = readUntil(clientSocket, (text) => text.includes("echo:ping"));
    clientSocket.write("ping");
    const tunnelResponse = await echoPromise;
    expect(initialOutput + tunnelResponse).toContain("echo:initial-head");
    expect(tunnelResponse).toContain("echo:ping");

    clientSocket.destroy();
    server.close();
  });

  it("rejects disallowed hosts, suffix spoofs, raw IP literals, and blocked resolved IPs with 403 and never calls connectTarget", async () => {
    const cases: Array<{ authority: string; resolvedIp?: string }> = [
      { authority: "example.com:443" },
      { authority: "googleapis.com.evil.com:443" },
      { authority: "127.0.0.1:443" },
      { authority: "142.250.0.1:443" },
      { authority: "[::1]:443" },
      { authority: "accounts.google.com:443", resolvedIp: "127.0.0.1" },
      { authority: "accounts.google.com:443", resolvedIp: "::1" },
      { authority: "accounts.google.com:443", resolvedIp: "10.0.0.5" },
      { authority: "accounts.google.com:443", resolvedIp: "172.16.0.2" },
      { authority: "accounts.google.com:443", resolvedIp: "192.168.1.1" },
      { authority: "accounts.google.com:443", resolvedIp: "169.254.169.254" },
      { authority: "accounts.google.com:443", resolvedIp: "100.64.0.10" },
      { authority: "accounts.google.com:443", resolvedIp: "::ffff:127.0.0.1" }
    ];

    for (const testCase of cases) {
      const lookupAll = vi.fn(async () => [
        {
          address: testCase.resolvedIp ?? "142.250.0.1",
          family: (testCase.resolvedIp ?? "").includes(":") ? 6 : 4
        }
      ]);
      const connectTarget = vi.fn(() => createEchoUpstream());
      const server = createAllowlistProxyServer({ lookupAll, connectTarget });

      const [clientSocket, serverSocket] = createSocketPair();
      server.emit("connection", serverSocket);

      const closed = new Promise<void>((resolve) => {
        serverSocket.once("close", () => resolve());
      });
      const responsePromise = readUntil(clientSocket, () => false);

      clientSocket.write(
        `CONNECT ${testCase.authority} HTTP/1.1\r\nHost: ${testCase.authority}\r\n\r\n`
      );

      const response = await responsePromise;
      await closed;

      expect(response, `failed for ${testCase.authority} -> ${testCase.resolvedIp}`).toBe(
        "HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"
      );
      expect(serverSocket.destroyed).toBe(true);
      expect(connectTarget).not.toHaveBeenCalled();

      server.close();
    }
  });

  it("prefers IPv4 in CONNECT and falls back across validated targets on ENETUNREACH/EHOSTUNREACH", async () => {
    const lookupAll = vi.fn(async () => [
      { address: "2607:f8b0:4005:80b::200e", family: 6 },
      { address: "142.250.0.10", family: 4 }
    ]);
    const connectTarget = vi
      .fn()
      .mockImplementationOnce(() => {
        const err = new Error("connect ENETUNREACH") as NodeJS.ErrnoException;
        err.code = "ENETUNREACH";
        throw err;
      })
      .mockImplementationOnce(() => createEchoUpstream());

    const server = createAllowlistProxyServer({ lookupAll, connectTarget });
    const [clientSocket, serverSocket] = createSocketPair();
    server.emit("connection", serverSocket);

    const handshakePromise = readUntil(clientSocket, (text) => text.includes("\r\n\r\n"));
    clientSocket.write(
      "CONNECT generativelanguage.googleapis.com:443 HTTP/1.1\r\nHost: generativelanguage.googleapis.com:443\r\n\r\n"
    );

    const handshake = await handshakePromise;
    expect(handshake).toBe("HTTP/1.1 200 Connection Established\r\n\r\n");
    expect(connectTarget).toHaveBeenNthCalledWith(1, {
      hostname: "generativelanguage.googleapis.com",
      ip: "142.250.0.10",
      family: 4,
      port: 443
    });
    expect(connectTarget).toHaveBeenNthCalledWith(2, {
      hostname: "generativelanguage.googleapis.com",
      ip: "2607:f8b0:4005:80b::200e",
      family: 6,
      port: 443
    });

    clientSocket.destroy();
    server.close();
  });

  it("restricts CONNECT strictly to port 443 and rejects non-443 CONNECT requests with 403", async () => {
    for (const authority of ["oauth2.googleapis.com:80", "accounts.google.com:8443"]) {
      const lookupAll = vi.fn(async () => [{ address: "142.250.0.10", family: 4 }]);
      const connectTarget = vi.fn(() => createEchoUpstream());
      const server = createAllowlistProxyServer({ lookupAll, connectTarget });

      const [clientSocket, serverSocket] = createSocketPair();
      server.emit("connection", serverSocket);
      const closed = new Promise<void>((resolve) => {
        serverSocket.once("close", () => resolve());
      });
      const responsePromise = readUntil(clientSocket, () => false);
      clientSocket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);

      expect(await responsePromise).toBe("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      await closed;
      expect(connectTarget).not.toHaveBeenCalled();
      server.close();
    }
  });

  it("times out stalled upstream CONNECT dials after 15_000ms with 502 Bad Gateway", async () => {
    vi.useFakeTimers();
    try {
      const lookupAll = vi.fn(async () => [{ address: "142.250.0.10", family: 4 }]);
      const stalledUpstream = createEchoUpstream() as Duplex & { connecting?: boolean };
      stalledUpstream.connecting = true;
      const server = createAllowlistProxyServer({
        lookupAll,
        connectTarget: () => stalledUpstream
      });

      const [clientSocket, serverSocket] = createSocketPair();
      server.emit("connection", serverSocket);
      const closed = new Promise<void>((resolve) => {
        serverSocket.once("close", () => resolve());
      });
      const responsePromise = readUntil(clientSocket, () => false);
      clientSocket.write(
        "CONNECT generativelanguage.googleapis.com:443 HTTP/1.1\r\nHost: generativelanguage.googleapis.com:443\r\n\r\n"
      );

      await vi.advanceTimersByTimeAsync(15_000);
      expect(await responsePromise).toBe("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
      expect(stalledUpstream.destroyed).toBe(true);
      await closed;
      server.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

async function sendRawHttpRequest(
  server: http.Server,
  rawRequest: string
): Promise<string> {
  const [clientSocket, serverSocket] = createSocketPair();
  server.emit("connection", serverSocket);

  const responsePromise = readUntil(clientSocket, () => false);
  clientSocket.write(rawRequest);
  const rawResponse = await responsePromise;
  clientSocket.destroy();
  return rawResponse;
}

function decodeHttpBody(rawResponse: string): string {
  const separatorIndex = rawResponse.indexOf("\r\n\r\n");
  if (separatorIndex === -1) {
    return rawResponse;
  }
  const head = rawResponse.slice(0, separatorIndex).toLowerCase();
  const body = rawResponse.slice(separatorIndex + 4);
  if (!head.includes("transfer-encoding: chunked")) {
    return body;
  }

  let cursor = 0;
  let decoded = "";
  while (cursor < body.length) {
    const lineEnd = body.indexOf("\r\n", cursor);
    if (lineEnd === -1) {
      break;
    }
    const sizeHex = body.slice(cursor, lineEnd).trim();
    const size = Number.parseInt(sizeHex, 16);
    if (!Number.isFinite(size) || size === 0) {
      break;
    }
    const chunkStart = lineEnd + 2;
    decoded += body.slice(chunkStart, chunkStart + size);
    cursor = chunkStart + size + 2;
  }
  return decoded;
}

describe("OutboundAllowlistProxy HTTP forward proxy", () => {
  it("forwards allowlisted HTTP proxy requests to the pinned IP preserving the Host header", async () => {
    const lookupAll = vi.fn(async () => [{ address: "142.250.0.20", family: 4 }]);
    let capturedHeaders: http.OutgoingHttpHeaders | undefined;
    let capturedBody = "";

    const forwardHttp = vi.fn(
      async ({
        target,
        method,
        path,
        headers,
        req,
        res
      }: {
        target: { hostname: string; ip: string; family: 4 | 6; port: number };
        method: string;
        path: string;
        headers: http.OutgoingHttpHeaders;
        req: http.IncomingMessage;
        res: http.ServerResponse;
      }) => {
        capturedHeaders = headers;
        for await (const chunk of req) {
          capturedBody += Buffer.from(chunk).toString("utf8");
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            target,
            method,
            path,
            hostHeader: headers.host
          })
        );
      }
    );

    const server = createAllowlistProxyServer({ lookupAll, forwardHttp });
    const payload = JSON.stringify({ grant_type: "refresh_token" });
    const rawResponse = await sendRawHttpRequest(
      server,
      [
        "POST http://oauth2.googleapis.com/token?alt=json HTTP/1.1",
        "Host: oauth2.googleapis.com",
        "Authorization: Bearer test-token",
        "Proxy-Connection: keep-alive",
        `Content-Length: ${Buffer.byteLength(payload)}`,
        "Connection: close",
        "",
        payload
      ].join("\r\n")
    );

    expect(rawResponse).toContain("HTTP/1.1 200 OK");
    expect(forwardHttp).toHaveBeenCalledTimes(1);
    expect(capturedHeaders?.host).toBe("oauth2.googleapis.com");
    expect(capturedHeaders?.authorization).toBe("Bearer test-token");
    expect(capturedHeaders?.["proxy-connection"]).toBeUndefined();
    expect(capturedBody).toBe(payload);

    const jsonBody = decodeHttpBody(rawResponse);
    expect(JSON.parse(jsonBody)).toEqual({
      target: {
        hostname: "oauth2.googleapis.com",
        ip: "142.250.0.20",
        family: 4,
        port: 80
      },
      method: "POST",
      path: "/token?alt=json",
      hostHeader: "oauth2.googleapis.com"
    });

    server.close();
  });

  it("returns 403 Forbidden and never forwards disallowed hosts, raw IPs, spoofed Host headers, or blocked resolved IPs", async () => {
    const cases: Array<{ url: string; hostHeader: string; resolvedIp?: string }> = [
      { url: "http://example.com/secret", hostHeader: "example.com" },
      { url: "http://googleapis.com.evil.com/token", hostHeader: "googleapis.com.evil.com" },
      { url: "http://127.0.0.1/admin", hostHeader: "127.0.0.1" },
      { url: "http://142.250.0.1/", hostHeader: "142.250.0.1" },
      { url: "http://[::1]/", hostHeader: "[::1]" },
      { url: "http://oauth2.googleapis.com/token", hostHeader: "127.0.0.1:8787" },
      { url: "http://oauth2.googleapis.com/token", hostHeader: "oauth2.googleapis.com", resolvedIp: "127.0.0.1" },
      { url: "http://oauth2.googleapis.com/token", hostHeader: "oauth2.googleapis.com", resolvedIp: "10.0.0.5" },
      { url: "http://oauth2.googleapis.com/token", hostHeader: "oauth2.googleapis.com", resolvedIp: "100.64.0.10" },
      { url: "http://oauth2.googleapis.com/token", hostHeader: "oauth2.googleapis.com", resolvedIp: "169.254.169.254" },
      { url: "http://oauth2.googleapis.com/token", hostHeader: "oauth2.googleapis.com", resolvedIp: "::1" },
      { url: "http://oauth2.googleapis.com/token", hostHeader: "oauth2.googleapis.com", resolvedIp: "::ffff:127.0.0.1" }
    ];

    for (const testCase of cases) {
      const lookupAll = vi.fn(async () => [
        {
          address: testCase.resolvedIp ?? "142.250.0.20",
          family: (testCase.resolvedIp ?? "").includes(":") ? 6 : 4
        }
      ]);
      const forwardHttp = vi.fn();
      const server = createAllowlistProxyServer({ lookupAll, forwardHttp });

      const rawResponse = await sendRawHttpRequest(
        server,
        [
          `GET ${testCase.url} HTTP/1.1`,
          `Host: ${testCase.hostHeader}`,
          "Connection: close",
          "",
          ""
        ].join("\r\n")
      );

      expect(rawResponse, `expected 403 for ${testCase.url}`).toContain("HTTP/1.1 403 Forbidden");
      expect(forwardHttp).not.toHaveBeenCalled();

      server.close();
    }
  });

  it("rejects relative non-proxy requests and malformed Host header ports without forwarding", async () => {
    const forwardHttp = vi.fn();
    const server = createAllowlistProxyServer({ forwardHttp });

    const relativeResponse = await sendRawHttpRequest(
      server,
      ["GET /api/health HTTP/1.1", "Host: 127.0.0.1:3128", "Connection: close", "", ""].join("\r\n")
    );
    expect(relativeResponse).toContain("HTTP/1.1 400 Bad Request");

    const malformedPortResponse = await sendRawHttpRequest(
      server,
      [
        "GET http://oauth2.googleapis.com/token HTTP/1.1",
        "Host: oauth2.googleapis.com:abc",
        "Connection: close",
        "",
        ""
      ].join("\r\n")
    );
    expect(malformedPortResponse).toContain("HTTP/1.1 400 Bad Request");
    expect(forwardHttp).not.toHaveBeenCalled();

    server.close();
  });

  it("handles upstream connect errors with 502 Bad Gateway and waits for async connect events", async () => {
    const lookupAll = vi.fn(async () => [{ address: "142.250.0.10", family: 4 }]);
    const failingServer = createAllowlistProxyServer({
      lookupAll,
      connectTarget: () => {
        throw new Error("ECONNREFUSED");
      }
    });

    const [c1, s1] = createSocketPair();
    failingServer.emit("connection", s1);
    const closed = new Promise<void>((resolve) => {
      s1.once("close", () => resolve());
    });
    const res1Promise = readUntil(c1, () => false);
    c1.write(
      "CONNECT generativelanguage.googleapis.com:443 HTTP/1.1\r\nHost: generativelanguage.googleapis.com:443\r\n\r\n"
    );
    expect(await res1Promise).toBe("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
    await closed;
    failingServer.close();

    const upstream = createEchoUpstream() as Duplex & { connecting?: boolean };
    upstream.connecting = true;
    const delayedServer = createAllowlistProxyServer({
      lookupAll,
      connectTarget: () => {
        queueMicrotask(() => {
          upstream.connecting = false;
          upstream.emit("connect");
        });
        return upstream;
      }
    });

    const [c2, s2] = createSocketPair();
    delayedServer.emit("connection", s2);
    const handshakePromise = readUntil(c2, (text) => text.includes("\r\n\r\n"));
    c2.write(
      "CONNECT generativelanguage.googleapis.com:443 HTTP/1.1\r\nHost: generativelanguage.googleapis.com:443\r\n\r\n"
    );
    expect(await handshakePromise).toBe("HTTP/1.1 200 Connection Established\r\n\r\n");
    c2.destroy();
    delayedServer.close();
  });
});

describe("Plan 23: developer hosts and wildcards", () => {
  it("matches exact hosts and *.domain wildcards (subdomains only, no suffix spoofs)", () => {
    const allowed = ["registry.npmjs.org", "*.githubusercontent.com"];
    expect(isAllowedHost("registry.npmjs.org", allowed)).toBe(true);
    expect(isAllowedHost("REGISTRY.npmjs.org", allowed)).toBe(true);
    expect(isAllowedHost("objects.githubusercontent.com", allowed)).toBe(true);
    expect(isAllowedHost("a.b.githubusercontent.com", allowed)).toBe(true);
    expect(isAllowedHost("githubusercontent.com", allowed)).toBe(false);
    expect(isAllowedHost("evilgithubusercontent.com", allowed)).toBe(false);
    expect(isAllowedHost("githubusercontent.com.evil.io", allowed)).toBe(false);
    expect(isAllowedHost("npmjs.org", allowed)).toBe(false);
  });

  it("allows wildcard hosts through validation but still blocks private IPs behind them", async () => {
    const lookupPublic = vi.fn(async () => [{ address: "185.199.108.133", family: 4 }]);
    await expect(
      validateProxyDestination({
        host: "release-assets.githubusercontent.com",
        port: 443,
        allowedHosts: ["*.githubusercontent.com"],
        lookupAll: lookupPublic
      })
    ).resolves.toMatchObject({ ip: "185.199.108.133" });
    await expect(
      validateProxyDestination({
        host: "evil.githubusercontent.com",
        port: 443,
        allowedHosts: ["*.githubusercontent.com"],
        lookupAll: async () => [{ address: "10.0.0.5", family: 4 }]
      })
    ).rejects.toBeInstanceOf(ProxyDeniedError);
  });

  it("adds the developer host list by default; PROXY_DEVELOPER_HOSTS=off removes it", () => {
    const on = loadProxyConfig({});
    for (const host of ["registry.npmjs.org", "pypi.org", "files.pythonhosted.org", "proxy.golang.org", "static.crates.io", "rubygems.org", "github.com", "*.githubusercontent.com", "nodejs.org"]) {
      expect(on.allowedHosts).toContain(host);
    }
    expect(on.allowedHosts).toEqual(expect.arrayContaining([...DEFAULT_ALLOWED_PROXY_HOSTS]));
    expect(loadProxyConfig({ PROXY_DEVELOPER_HOSTS: "off" }).allowedHosts).not.toContain("pypi.org");
    // Never broad catch-alls: no bare TLD wildcards or object stores anyone can upload to.
    expect(DEVELOPER_PROXY_HOSTS.some((host) => /^\*\.[^.]+$/.test(host))).toBe(false);
    expect(DEVELOPER_PROXY_HOSTS).not.toContain("storage.googleapis.com");
    expect(DEVELOPER_PROXY_HOSTS).not.toContain("*.amazonaws.com");
  });

  it("accepts wildcard entries in EXTRA_ALLOWED_PROXY_HOSTS and rejects bare *", () => {
    expect(parseAllowedProxyHosts("*.example.dev, docs.rs")).toEqual(["*.example.dev", "docs.rs"]);
    expect(() => parseAllowedProxyHosts("*")).toThrow(/wildcard/i);
    expect(() => parseAllowedProxyHosts("*.com")).toThrow(/wildcard/i);
    expect(() => parseAllowedProxyHosts("foo.*.com")).toThrow(/wildcard/i);
  });
});

describe("Plan 23 B2: asking the relay about other hosts", () => {
  const basic = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;

  async function connect(
    options: Parameters<typeof createAllowlistProxyServer>[0],
    host: string,
    auth?: string
  ): Promise<string> {
    const server = createAllowlistProxyServer(options);
    const [clientSocket, serverSocket] = createSocketPair();
    server.emit("connection", serverSocket);
    const reply = readUntil(clientSocket, (text) => text.includes("\r\n\r\n"));
    clientSocket.write(
      `CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\n${auth ? `Proxy-Authorization: ${auth}\r\n` : ""}\r\n`
    );
    const text = await reply;
    clientSocket.destroy();
    server.close();
    return text;
  }

  it("parses the session identity from Proxy-Authorization", () => {
    expect(parseProxyIdentity(basic("s1", "tok"))).toEqual({ sessionId: "s1", token: "tok" });
    expect(parseProxyIdentity(undefined)).toBeNull();
    expect(parseProxyIdentity("Bearer x")).toBeNull();
    expect(parseProxyIdentity(basic("../etc", "tok"))).toBeNull();
    expect(parseProxyIdentity(basic("s1", ""))).toBeNull();
  });

  it("asks the relay for a host outside the list, with the session's identity", async () => {
    const lookupAll = vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]);
    const connectTarget = vi.fn(() => createEchoUpstream());
    const askHost = vi.fn(async () => true);
    const text = await connect({ lookupAll, connectTarget, askHost }, "docs.example.dev", basic("s1", "tok"));
    expect(text.startsWith("HTTP/1.1 200")).toBe(true);
    expect(askHost).toHaveBeenCalledWith({ sessionId: "s1", token: "tok", host: "docs.example.dev" });
  });

  it("refuses when the relay says no, when there is no identity, and private IPs even if allowed", async () => {
    const connectTarget = vi.fn(() => createEchoUpstream());
    const lookupPublic = vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]);
    expect(await connect({ lookupAll: lookupPublic, connectTarget, askHost: async () => false }, "docs.example.dev", basic("s1", "tok"))).toMatch(/^HTTP\/1.1 403/);
    const askHost = vi.fn(async () => true);
    expect(await connect({ lookupAll: lookupPublic, connectTarget, askHost }, "docs.example.dev")).toMatch(/^HTTP\/1.1 403/);
    expect(askHost).not.toHaveBeenCalled();
    const lookupPrivate = vi.fn(async () => [{ address: "10.1.2.3", family: 4 }]);
    expect(await connect({ lookupAll: lookupPrivate, connectTarget, askHost }, "docs.example.dev", basic("s1", "tok"))).toMatch(/^HTTP\/1.1 403/);
    expect(connectTarget).not.toHaveBeenCalled();
  });

  it("doesn't ask about hosts already on the list", async () => {
    const askHost = vi.fn(async () => false);
    const text = await connect(
      { lookupAll: async () => [{ address: "142.250.0.10", family: 4 }], connectTarget: () => createEchoUpstream(), askHost },
      "generativelanguage.googleapis.com",
      basic("s1", "tok")
    );
    expect(text.startsWith("HTTP/1.1 200")).toBe(true);
    expect(askHost).not.toHaveBeenCalled();
  });

  it("talks to the relay over its unix socket and denies when the relay is unreachable", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "proxy-relay-"));
    const socketPath = path.join(dir, "relay.sock");
    const seen: unknown[] = [];
    const relay = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        seen.push(JSON.parse(body));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ allow: true }));
      });
    });
    await new Promise<void>((resolve) => relay.listen(socketPath, resolve));
    try {
      const ask = createRelayHostClient(socketPath, 5_000);
      expect(await ask({ sessionId: "s1", token: "t", host: "docs.example.dev" })).toBe(true);
      expect(seen).toEqual([{ sessionId: "s1", token: "t", host: "docs.example.dev" }]);
    } finally {
      await new Promise<void>((resolve) => relay.close(() => resolve()));
    }
    expect(await createRelayHostClient(socketPath, 1_000)({ sessionId: "s1", token: "t", host: "x.dev" })).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("reads the relay socket path from PROXY_RELAY_SOCKET (off when unset)", () => {
    expect(loadProxyConfig({}).relaySocket).toBeNull();
    expect(loadProxyConfig({ PROXY_RELAY_SOCKET: "/run/relay-egress/relay.sock" }).relaySocket).toBe(
      "/run/relay-egress/relay.sock"
    );
  });
});

describe("OutboundAllowlistProxy configuration and lifecycle", () => {
  it("loads default PROXY_HOST, PROXY_PORT, and ALLOWED_PROXY_HOSTS and honors overrides", () => {
    expect(loadProxyConfig({ PROXY_DEVELOPER_HOSTS: "off" })).toMatchObject({
      host: "127.0.0.1",
      port: 3128,
      allowedHosts: [...DEFAULT_ALLOWED_PROXY_HOSTS]
    });

    expect(
      loadProxyConfig({
        PROXY_HOST: "0.0.0.0",
        PROXY_PORT: "8118",
        PROXY_DEVELOPER_HOSTS: "off",
        ALLOWED_PROXY_HOSTS: " generativelanguage.googleapis.com , accounts.google.com "
      })
    ).toMatchObject({
      host: "0.0.0.0",
      port: 8118,
      allowedHosts: ["generativelanguage.googleapis.com", "accounts.google.com"]
    });

    expect(() => loadProxyConfig({ PROXY_PORT: "0" })).toThrow(/PROXY_PORT/);
    expect(() => loadProxyConfig({ PROXY_PORT: "70000" })).toThrow(/PROXY_PORT/);
    expect(() => loadProxyConfig({ PROXY_PORT: "abc" })).toThrow(/PROXY_PORT/);
    expect(() => loadProxyConfig({ ALLOWED_PROXY_HOSTS: " , , " })).toThrow(
      /ALLOWED_PROXY_HOSTS/
    );

    expect(
      loadProxyConfig({
        PROXY_DEVELOPER_HOSTS: "off",
        EXTRA_ALLOWED_PROXY_HOSTS: " api.github.com , github.com, generativelanguage.googleapis.com "
      })
    ).toMatchObject({
      host: "127.0.0.1",
      port: 3128,
      allowedHosts: [...DEFAULT_ALLOWED_PROXY_HOSTS, "api.github.com", "github.com"]
    });

    expect(() => loadProxyConfig({ EXTRA_ALLOWED_PROXY_HOSTS: " , , " })).toThrow(
      /EXTRA_ALLOWED_PROXY_HOSTS/
    );
  });

  it("starts listening on configured host/port and shuts down cleanly", async () => {
    const running = await startAllowlistProxyServer({
      host: "127.0.0.1",
      port: 0
    });
    try {
      expect(running.host).toBe("127.0.0.1");
      expect(running.port).toBeGreaterThan(0);
      expect(running.server.listening).toBe(true);
    } finally {
      await running.close();
    }
    expect(running.server.listening).toBe(false);
  });
});
