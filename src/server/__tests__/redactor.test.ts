import { describe, expect, it } from "vitest";
import {
  collectSecretValues,
  createSecretRedactor,
  DEFAULT_SECRET_ENV_KEYS
} from "../redactor.js";

describe("secret redactor", () => {
  it("collects deduplicated longest-first env and extra secrets, ignoring short values", () => {
    const env = {
      GITHUB_PAT: "ghp_short",
      VERIFY_PASS: "12345", // < 6 chars: ignored
      SANDBOX_GH_TOKEN: "ghp_short_and_longer_token",
      UNRELATED_VAR: "should-not-be-collected",
      ANTHROPIC_API_KEY: "  "
    };
    const values = collectSecretValues(env, ["extra-secret-token", "ghp_short"]);
    expect(values).toEqual([
      "ghp_short_and_longer_token",
      "extra-secret-token",
      "ghp_short"
    ]);
    expect(DEFAULT_SECRET_ENV_KEYS).toContain("RELAY_VAPID_PRIVATE_KEY");
  });

  it("scrubs PEM private key blocks", () => {
    const redactor = createSecretRedactor();
    const input = [
      "before",
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIEowIBAAKCAQEA1234567890",
      "line2secretdata",
      "-----END RSA PRIVATE KEY-----",
      "after"
    ].join("\n");
    const out = redactor.redactText(input);
    expect(out).toBe("before\n[REDACTED:PEM]\nafter");
    expect(out).not.toContain("MIIEowIBAAKCAQEA");
  });

  it("scrubs literal secrets longest-first without leaving partial prefixes/suffixes", () => {
    const redactor = createSecretRedactor({
      secretValues: ["secret-12", "secret-123456789"]
    });
    expect(redactor.redactText("tok=secret-123456789 ok")).toBe("tok=[REDACTED] ok");
    expect(redactor.redactText("tok=secret-12 ok")).toBe("tok=[REDACTED] ok");
  });

  it("scrubs sensitive headers and Bearer tokens", () => {
    const redactor = createSecretRedactor();
    const text = [
      "Authorization: Bearer abcdef1234567890",
      "Proxy-Authorization: Basic dXNlcjpwYXNz",
      "Authorization: CustomScheme raw-token-value",
      "Cookie: session=xyz123; theme=dark",
      "Set-Cookie: sid=topsecret; HttpOnly",
      "X-Api-Key: secret-api-key-999",
      "Failed calling API with bearer mytoken_12345678"
    ].join("\n");

    const out = redactor.redactText(text);
    expect(out).not.toContain("abcdef1234567890");
    expect(out).not.toContain("dXNlcjpwYXNz");
    expect(out).not.toContain("raw-token-value");
    expect(out).not.toContain("xyz123");
    expect(out).not.toContain("topsecret");
    expect(out).not.toContain("secret-api-key-999");
    expect(out).not.toContain("mytoken_12345678");
    expect(out).toContain("Authorization: Bearer [REDACTED]");
    expect(out).toContain("Proxy-Authorization: Basic [REDACTED]");
    expect(out).toContain("X-Api-Key: [REDACTED]");
  });

  it("scrubs proxy URL credentials and known token patterns", () => {
    const redactor = createSecretRedactor();
    const text = [
      "proxy=http://sess-1:hmacsecret999@relay-proxy:3128",
      "gh=ghp_1234567890abcdefghij",
      "fg=github_pat_11ABCDEF0123456789abcdef",
      "ant=sk-ant-api03-abcdefghijklmnop",
      "goog=AIzaSyDummyKeyValue1234567890",
      "ts=tskey-auth-k1234567890abcd",
      "jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.signaturepart123"
    ].join("\n");

    const out = redactor.redactText(text);
    expect(out).toContain("proxy=http://[REDACTED]@relay-proxy:3128");
    expect(out).not.toContain("hmacsecret999");
    expect(out).not.toContain("ghp_1234567890");
    expect(out).not.toContain("github_pat_11ABCDEF");
    expect(out).not.toContain("sk-ant-api03");
    expect(out).not.toContain("AIzaSyDummyKeyValue");
    expect(out).not.toContain("tskey-auth-");
    expect(out).not.toContain("eyJhbGciOiJIUzI1NiJ9");
  });

  it("recursively redacts objects and arrays without mutating input and preserves benign text", () => {
    const redactor = createSecretRedactor({
      env: { GITHUB_PAT: "my-host-pat-value", VERIFY_PASS: "pass12" }
    });
    const input = {
      ok: true,
      count: 3,
      note: "Running vitest on src/server/app.ts",
      nested: [{ error: "bad auth with my-host-pat-value and pass12" }]
    };
    const output = redactor.redactValue(input);
    expect(output).toEqual({
      ok: true,
      count: 3,
      note: "Running vitest on src/server/app.ts",
      nested: [{ error: "bad auth with [REDACTED] and [REDACTED]" }]
    });
    expect(input.nested[0]!.error).toContain("my-host-pat-value");
  });

  it("includes ADB_PASSWORD, ADB_WALLET_PASSWORD, and ADB_HISTORY_PASSWORD in default secret redaction", () => {
    const redactor = createSecretRedactor({
      env: {
        ADB_PASSWORD: "oracle-main-secret-pass",
        ADB_WALLET_PASSWORD: "oracle-wallet-secret-pass",
        ADB_HISTORY_PASSWORD: "oracle-history-secret-pass"
      }
    });
    const out = redactor.redactText(
      "conn main=oracle-main-secret-pass wallet=oracle-wallet-secret-pass hist=oracle-history-secret-pass"
    );
    expect(out).not.toContain("oracle-main-secret-pass");
    expect(out).not.toContain("oracle-wallet-secret-pass");
    expect(out).not.toContain("oracle-history-secret-pass");
    expect(out).toBe("conn main=[REDACTED] wallet=[REDACTED] hist=[REDACTED]");
  });
});
