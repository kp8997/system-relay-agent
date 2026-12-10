import { describe, expect, it } from "vitest";
import { AdbClient, type OracleModuleLike } from "../adb/client.js";
import type { OracleConnectionLike } from "../adb/ddl.js";
import {
  buildOracleTextQuery,
  fuseHybridScores,
  KEYWORD_WEIGHT,
  MIN_VECTOR_ONLY_SCORE
} from "../adb/hybridSearch.js";
import { OracleMemoryIndex } from "../adb/memoryIndex.js";
import { loadAdbConfig } from "../config.js";

describe("buildOracleTextQuery", () => {
  it("escapes each word and accumulates them", () => {
    expect(buildOracleTextQuery("Path Guard")).toBe("{Path} ACCUM {Guard}");
    // Operators and wildcards stay literal inside braces.
    expect(buildOracleTextQuery("NJS-098 50% a&b NEAR")).toBe("{NJS-098} ACCUM {50%} ACCUM {a&b} ACCUM {NEAR}");
  });

  it("strips characters that could break out of the braces", () => {
    expect(buildOracleTextQuery("x} OR {y \\z")).toBe("{x} ACCUM {OR} ACCUM {y} ACCUM {z}");
  });

  it("drops punctuation-only and repeated words, caps the term count", () => {
    expect(buildOracleTextQuery("  -- ?? !! ")).toBeNull();
    expect(buildOracleTextQuery("Wallet wallet WALLET")).toBe("{Wallet}");
    const many = Array.from({ length: 20 }, (_, i) => `w${i}`).join(" ");
    expect(buildOracleTextQuery(many)!.split(" ACCUM ")).toHaveLength(12);
  });

  it("keeps non-Latin words", () => {
    expect(buildOracleTextQuery("phiên làm việc")).toBe("{phiên} ACCUM {làm} ACCUM {việc}");
  });
});

describe("fuseHybridScores", () => {
  it("drops vector-only noise below the floor, so nonsense finds nothing", () => {
    const vector = new Map([
      ["a", 0.23],
      ["b", 0.27]
    ]);
    expect(fuseHybridScores(vector, new Map())).toEqual([]);
    expect(MIN_VECTOR_ONLY_SCORE).toBeGreaterThan(0.27);
  });

  it("keeps a keyword match even when its vector score is weak", () => {
    const fused = fuseHybridScores(new Map([["exact", 0.25]]), new Map([["exact", 11]]));
    expect(fused).toEqual([{ id: "exact", score: 0.25 + KEYWORD_WEIGHT * 1 * 0.75 }]);
  });

  it("ranks an exact term match above a merely related item", () => {
    const vector = new Map([
      ["related", 0.45],
      ["exact", 0.4]
    ]);
    const fused = fuseHybridScores(vector, new Map([["exact", 46]]));
    expect(fused.map((h) => h.id)).toEqual(["exact", "related"]);
    expect(fused[1]!.score).toBe(0.45);
  });

  it("normalises keyword scores to the best match and stays within 0..1", () => {
    const fused = fuseHybridScores(
      new Map([
        ["a", 0.9],
        ["b", 0.5]
      ]),
      new Map([
        ["a", 80],
        ["b", 40]
      ])
    );
    expect(fused[0]).toEqual({ id: "a", score: 0.95 });
    expect(fused[1]).toEqual({ id: "b", score: 0.5 + 0.5 * 0.5 * 0.5 });
    for (const hit of fused) {
      expect(hit.score).toBeLessThanOrEqual(1);
    }
  });
});

describe("OracleMemoryIndex.search (chunks mode)", () => {
  function itemRow(id: string, title: string, content: string) {
    return {
      ID: id,
      SOURCE_KIND: "session_message",
      AUTHORITY_TIER: 1,
      STATUS: "active",
      SOURCE_GROUP_KEY: `group:${id}`,
      REPO_NAME: "relay",
      SESSION_ID: "s1",
      MESSAGE_ID: id,
      FILE_PATH: null,
      TITLE: title,
      CONTENT: content,
      CONTENT_SHA256: id,
      METADATA: "{}",
      CREATED_AT: new Date("2026-12-01T00:00:00Z"),
      UPDATED_AT: new Date("2026-12-01T00:00:00Z")
    };
  }

  function makeIndex(options: { keyword: "ok" | "error"; vectorTop: Array<[string, number]> }) {
    const sql: string[] = [];
    const bindLog: Array<Record<string, unknown>> = [];
    const rows = {
      related: itemRow("related", "Related", "Rendering PDF pages for review"),
      exact: itemRow("exact", "Exact", "Ran pdftoppm -png on the CV")
    };
    const conn: OracleConnectionLike = {
      async execute<T>(statement: string, binds?: unknown) {
        sql.push(statement);
        const b = (binds ?? {}) as Record<string, unknown>;
        bindLog.push(b);
        if (/FROM memory_meta/i.test(statement)) return { rows: [{ VALUE: "chunks" } as T] };
        if (/CONTAINS\((?:mi\.)?content/i.test(statement)) {
          if (options.keyword === "error") throw new Error("DRG-50901: text query parser syntax error");
          expect(b.textQuery).toBe("{pdftoppm}");
          return { rows: [{ ITEM_ID: "exact", SCORE: 11 } as T] };
        }
        if (/mc\.item_id IN/i.test(statement)) {
          return { rows: [{ ITEM_ID: "exact", SCORE: 0.25 } as T] };
        }
        if (/FROM memory_chunks/i.test(statement)) {
          return { rows: options.vectorTop.map(([id, score]) => ({ ITEM_ID: id, SCORE: score }) as T) };
        }
        if (/FROM memory_items\s+WHERE id IN/i.test(statement)) {
          const wanted = Object.values(b) as string[];
          return { rows: wanted.map((id) => rows[id as keyof typeof rows]).filter(Boolean) as T[] };
        }
        return { rows: [] as T[] };
      },
      async commit() {},
      async close() {}
    };
    const client = new AdbClient({
      config: loadAdbConfig({ ADB_BACKEND: "oracle", ADB_USER: "u", ADB_PASSWORD: "p", ADB_CONNECT_STRING: "c" }),
      oracleModuleLoader: async (): Promise<OracleModuleLike> => ({
        DB_TYPE_CLOB: Symbol("CLOB"),
        createPool: async () => ({ getConnection: async () => conn, close: async () => {} })
      })
    });
    return { index: new OracleMemoryIndex(client), sql, binds: bindLog };
  }

  it("finds an exact term the vectors rank low, and ranks it first", async () => {
    const { index, sql } = makeIndex({ keyword: "ok", vectorTop: [["related", 0.42]] });
    const res = await index.search({ query: "pdftoppm", scope: "all", limit: 10 });
    expect(res.state).toBe("ok");
    expect(res.hits.map((h) => h.id)).toEqual(["exact", "related"]);
    expect(sql.some((s) => /mc\.item_id IN/i.test(s))).toBe(true);
  });

  it("narrows both legs to what the viewer may see before ranking (plan 48)", async () => {
    const { index, sql, binds } = makeIndex({ keyword: "ok", vectorTop: [["related", 0.42]] });
    await index.search({
      query: "pdftoppm",
      scope: "all",
      viewer: { kind: "repo", repoName: "relay", sessionId: "s9" },
      limit: 10
    });
    const vector = sql.findIndex((s) => /FROM memory_chunks mc\s+JOIN memory_items/i.test(s));
    const keyword = sql.findIndex((s) => /CONTAINS\(mi\.content/i.test(s));
    for (const idx of [vector, keyword]) {
      expect(sql[idx]).toMatch(/mi\.repo_name = :vRepo/);
      expect(sql[idx]).toMatch(/FETCH FIRST :lim ROWS ONLY/);
      expect(binds[idx]).toMatchObject({ vRepo: "relay", vSid: "s9", lim: 60 });
    }
  });

  it("stays vector-only when Oracle Text fails", async () => {
    const { index } = makeIndex({ keyword: "error", vectorTop: [["related", 0.42]] });
    const res = await index.search({ query: "pdftoppm", scope: "all", limit: 10 });
    expect(res.state).toBe("ok");
    expect(res.hits.map((h) => h.id)).toEqual(["related"]);
  });

  it("returns nothing for a query that only matches noise", async () => {
    const { index } = makeIndex({ keyword: "error", vectorTop: [["related", 0.22]] });
    const res = await index.search({ query: "zzqxv", scope: "all", limit: 10 });
    expect(res).toEqual({ state: "ok", hits: [] });
  });
});
