/**
 * Plan 32: Oracle Autonomous AI Database 26ai DDL and schema bootstrapper.
 *
 * Covers Part A (memory_meta, memory_items, Hybrid Vector Index + explicit memory_chunks fallback,
 * memory_edges + SQL/PGQ Property Graph) and Part B (usage_turns, audit_approvals,
 * audit_git_actions, audit_broker_actions, usage_daily).
 */

export interface OracleConnectionLike {
  execute<T = unknown>(
    sql: string,
    binds?: unknown,
    options?: Record<string, unknown>
  ): Promise<{ rows?: T[]; rowsAffected?: number }>;
  commit(): Promise<void>;
  close(): Promise<void>;
}

export const ADB_INDEX_MODE_META_KEY = "index_mode";
export const ADB_EMBED_MODEL_META_KEY = "embed_model";
export const ADB_EMBED_DIM_META_KEY = "embed_dim";

export const MEMORY_META_DDL = `
CREATE TABLE memory_meta (
  key         VARCHAR2(64) PRIMARY KEY,
  value       VARCHAR2(512) NOT NULL,
  updated_at  TIMESTAMP WITH TIME ZONE NOT NULL
)`;

export const MEMORY_ITEMS_DDL = `
CREATE TABLE memory_items (
  id                VARCHAR2(128) PRIMARY KEY,
  source_kind       VARCHAR2(24) NOT NULL,
  authority_tier    NUMBER(1) NOT NULL,
  status            VARCHAR2(16) DEFAULT 'active' NOT NULL,
  source_group_key  VARCHAR2(128) NOT NULL,
  repo_name         VARCHAR2(256),
  session_id        VARCHAR2(64),
  message_id        VARCHAR2(64),
  file_path         VARCHAR2(512),
  title             VARCHAR2(512),
  content           CLOB NOT NULL,
  content_sha256    VARCHAR2(64) NOT NULL,
  metadata          JSON,
  created_at        TIMESTAMP WITH TIME ZONE NOT NULL,
  updated_at        TIMESTAMP WITH TIME ZONE NOT NULL
)`;

export const MEMORY_ITEMS_INDEXES_DDL: readonly string[] = [
  `CREATE INDEX idx_memory_items_filter ON memory_items (status, source_kind, repo_name, updated_at DESC)`,
  `CREATE INDEX idx_memory_items_session ON memory_items (session_id)`,
  `CREATE INDEX idx_memory_items_sha ON memory_items (content_sha256)`,
  `CREATE INDEX idx_memory_items_group ON memory_items (source_group_key)`
];

export function buildCreateVectorizerSql(embedModel: string): string {
  const safeModel = embedModel.replace(/[^A-Za-z0-9_]/g, "");
  return `
BEGIN
  DBMS_VECTOR_CHAIN.CREATE_PREFERENCE(
    pref_name => 'relay_memory_vectorizer',
    pref_type => DBMS_VECTOR_CHAIN.VECTORIZER,
    params    => JSON('{
      "vector_idxtype": "ivf",
      "distance": "cosine",
      "model": "${safeModel}",
      "by": "words",
      "max": 300,
      "overlap": 40
    }')
  );
END;`;
}

export const MEMORY_ITEMS_HVX_DDL = `
CREATE HYBRID VECTOR INDEX memory_items_hvx
  ON memory_items (content)
  FILTER BY source_kind, status, repo_name, authority_tier
  PARAMETERS ('VECTORIZER relay_memory_vectorizer MAINTENANCE MANUAL SYNC (MANUAL)')`;

export const MEMORY_CHUNKS_FALLBACK_DDL = `
CREATE TABLE memory_chunks (
  id          VARCHAR2(160) PRIMARY KEY,
  item_id     VARCHAR2(128) NOT NULL REFERENCES memory_items(id) ON DELETE CASCADE,
  chunk_no    NUMBER(6) NOT NULL,
  content     CLOB NOT NULL,
  embedding   VECTOR(384, FLOAT32) NOT NULL
)`;

export const MEMORY_CHUNKS_INDEXES_DDL: readonly string[] = [
  `CREATE INDEX idx_memory_chunks_item ON memory_chunks (item_id)`,
  `CREATE VECTOR INDEX memory_chunks_vx ON memory_chunks (embedding) ORGANIZATION NEIGHBOR PARTITIONS DISTANCE COSINE`,
  `CREATE INDEX memory_items_txt ON memory_items (content) INDEXTYPE IS CTXSYS.CONTEXT PARAMETERS ('SYNC (MANUAL)')`
];

export const MEMORY_EDGES_DDL = `
CREATE TABLE memory_edges (
  id          VARCHAR2(128) PRIMARY KEY,
  src_id      VARCHAR2(128) NOT NULL REFERENCES memory_items(id) ON DELETE CASCADE,
  dst_id      VARCHAR2(128) NOT NULL REFERENCES memory_items(id) ON DELETE CASCADE,
  rel_type    VARCHAR2(32) NOT NULL,
  created_at  TIMESTAMP WITH TIME ZONE NOT NULL
)`;

export const MEMORY_EDGES_INDEXES_DDL: readonly string[] = [
  `CREATE INDEX idx_memory_edges_src ON memory_edges (src_id, rel_type)`,
  `CREATE INDEX idx_memory_edges_dst ON memory_edges (dst_id, rel_type)`
];

export const RELAY_BRAIN_GRAPH_DDL = `
CREATE PROPERTY GRAPH relay_brain_graph
  VERTEX TABLES (
    memory_items
      KEY (id)
      LABEL item
      PROPERTIES (id, source_kind, authority_tier, status, repo_name, title, file_path)
  )
  EDGE TABLES (
    memory_edges
      KEY (id)
      SOURCE KEY (src_id) REFERENCES memory_items (id)
      DESTINATION KEY (dst_id) REFERENCES memory_items (id)
      LABEL rel
      PROPERTIES (rel_type)
  )`;

export const USAGE_TURNS_DDL = `
CREATE TABLE usage_turns (
  id                  VARCHAR2(64) PRIMARY KEY,
  session_id          VARCHAR2(64) NOT NULL,
  message_id          VARCHAR2(64),
  provider_id         VARCHAR2(32) NOT NULL,
  model_id            VARCHAR2(128),
  input_tokens        NUMBER(14) DEFAULT 0 NOT NULL,
  output_tokens       NUMBER(14) DEFAULT 0 NOT NULL,
  cached_read_tokens  NUMBER(14) DEFAULT 0 NOT NULL,
  cached_write_tokens NUMBER(14) DEFAULT 0 NOT NULL,
  thought_tokens      NUMBER(14) DEFAULT 0 NOT NULL,
  total_tokens        NUMBER(14) DEFAULT 0 NOT NULL,
  stop_reason         VARCHAR2(64),
  duration_ms         NUMBER(14) DEFAULT 0 NOT NULL,
  created_at          TIMESTAMP WITH TIME ZONE NOT NULL
)`;

export const AUDIT_APPROVALS_DDL = `
CREATE TABLE audit_approvals (
  id          VARCHAR2(64) PRIMARY KEY,
  session_id  VARCHAR2(64) NOT NULL,
  repo_name   VARCHAR2(256),
  tool_name   VARCHAR2(128) NOT NULL,
  tier        NUMBER(1) NOT NULL,
  title       VARCHAR2(512) NOT NULL,
  status      VARCHAR2(32) NOT NULL,
  decision    VARCHAR2(32),
  detail_json VARCHAR2(4000),
  created_at  TIMESTAMP WITH TIME ZONE NOT NULL,
  resolved_at TIMESTAMP WITH TIME ZONE
)`;

export const AUDIT_GIT_ACTIONS_DDL = `
CREATE TABLE audit_git_actions (
  id          VARCHAR2(64) PRIMARY KEY,
  session_id  VARCHAR2(64),
  repo_name   VARCHAR2(256) NOT NULL,
  action      VARCHAR2(32) NOT NULL,
  branch      VARCHAR2(256),
  outcome     VARCHAR2(32) NOT NULL,
  url         VARCHAR2(1024),
  detail_json VARCHAR2(4000),
  created_at  TIMESTAMP WITH TIME ZONE NOT NULL
)`;

export const AUDIT_BROKER_ACTIONS_DDL = `
CREATE TABLE audit_broker_actions (
  id          VARCHAR2(64) PRIMARY KEY,
  session_id  VARCHAR2(64) NOT NULL,
  repo_name   VARCHAR2(256),
  action      VARCHAR2(128) NOT NULL,
  scope       VARCHAR2(64) NOT NULL,
  outcome     VARCHAR2(64) NOT NULL,
  detail_json VARCHAR2(4000),
  created_at  TIMESTAMP WITH TIME ZONE NOT NULL
)`;

export const USAGE_DAILY_DDL = `
CREATE TABLE usage_daily (
  day_utc             VARCHAR2(10) NOT NULL,
  provider_id         VARCHAR2(32) NOT NULL,
  model_id            VARCHAR2(128) DEFAULT 'default' NOT NULL,
  turns               NUMBER(12) DEFAULT 0 NOT NULL,
  input_tokens        NUMBER(16) DEFAULT 0 NOT NULL,
  output_tokens       NUMBER(16) DEFAULT 0 NOT NULL,
  cached_read_tokens  NUMBER(16) DEFAULT 0 NOT NULL,
  thought_tokens      NUMBER(16) DEFAULT 0 NOT NULL,
  total_tokens        NUMBER(16) DEFAULT 0 NOT NULL,
  total_duration_ms   NUMBER(16) DEFAULT 0 NOT NULL,
  updated_at          TIMESTAMP WITH TIME ZONE NOT NULL,
  CONSTRAINT pk_usage_daily PRIMARY KEY (day_utc, provider_id, model_id)
)`;

export const HISTORY_INDEXES_DDL: readonly string[] = [
  `CREATE INDEX idx_usage_turns_created ON usage_turns (created_at DESC)`,
  `CREATE INDEX idx_audit_approvals_repo ON audit_approvals (repo_name, created_at DESC)`,
  `CREATE INDEX idx_audit_git_repo ON audit_git_actions (repo_name, created_at DESC)`,
  `CREATE INDEX idx_audit_broker_repo ON audit_broker_actions (repo_name, created_at DESC)`
];

export function buildLoadOnnxModelSql(input: {
  modelName: string;
  modelUri: string;
  credentialName?: string | null;
}): string {
  const safeName = input.modelName.replace(/[^A-Za-z0-9_]/g, "");
  const safeUri = input.modelUri.replace(/'/g, "''");
  const credExpr = input.credentialName
    ? `'${input.credentialName.replace(/'/g, "''")}'`
    : "NULL";
  return `
BEGIN
  DBMS_VECTOR.LOAD_ONNX_MODEL_CLOUD(
    model_name => '${safeName}',
    credential => ${credExpr},
    uri        => '${safeUri}',
    metadata   => JSON('{"function":"embedding","embeddingOutput":"embedding","input":{"input":["DATA"]}}')
  );
END;`;
}

function isAlreadyExistsOracleError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    /ORA-00955|ORA-01408|ORA-40816|ORA-29879|ORA-02261|ORA-02264|already exists|name is already used/i.test(
      message
    )
  );
}

async function execIgnoreExisting(conn: OracleConnectionLike, sql: string): Promise<void> {
  try {
    await conn.execute(sql);
  } catch (error) {
    if (!isAlreadyExistsOracleError(error)) {
      throw error;
    }
  }
}

export interface BootstrapSchemaResult {
  indexMode: "hvx" | "chunks";
  onnxLoaded: boolean;
  /** Whether the embedding model exists in the schema after bootstrap (null when unknown). */
  modelPresent: boolean | null;
}

/**
 * Whether `modelName` is loaded in the connected schema. Unquoted Oracle names are stored in
 * upper case. Returns null when the dictionary view can't be read, so callers don't misreport.
 */
export async function embedModelExists(
  conn: OracleConnectionLike,
  modelName: string
): Promise<boolean | null> {
  const name = modelName.replace(/[^A-Za-z0-9_]/g, "").toUpperCase();
  if (!name) return false;
  try {
    const res = await conn.execute<{ N?: number }>(
      "SELECT COUNT(*) AS N FROM user_mining_models WHERE model_name = :name",
      { name }
    );
    return Number(res.rows?.[0]?.N ?? 0) > 0;
  } catch {
    return null;
  }
}

export async function bootstrapAdbSchema(
  conn: OracleConnectionLike,
  options: { embedModel: string; embedModelUri?: string | null }
): Promise<BootstrapSchemaResult> {
  const baseDdls = [
    MEMORY_META_DDL,
    MEMORY_ITEMS_DDL,
    ...MEMORY_ITEMS_INDEXES_DDL,
    MEMORY_EDGES_DDL,
    ...MEMORY_EDGES_INDEXES_DDL,
    USAGE_TURNS_DDL,
    AUDIT_APPROVALS_DDL,
    AUDIT_GIT_ACTIONS_DDL,
    AUDIT_BROKER_ACTIONS_DDL,
    USAGE_DAILY_DDL,
    ...HISTORY_INDEXES_DDL
  ];
  for (const ddl of baseDdls) {
    await execIgnoreExisting(conn, ddl);
  }

  // Graph creation (SQL:2023 SQL/PGQ)
  await execIgnoreExisting(conn, RELAY_BRAIN_GRAPH_DDL);

  // Optional in-DB ONNX load from an Object Storage URI, only when the model isn't there yet:
  // loading again on every start would re-download the file and fail with "already exists".
  let modelPresent = await embedModelExists(conn, options.embedModel);
  let onnxLoaded = modelPresent === true;
  if (options.embedModelUri && modelPresent !== true) {
    try {
      await conn.execute(
        buildLoadOnnxModelSql({
          modelName: options.embedModel,
          modelUri: options.embedModelUri
        })
      );
      onnxLoaded = true;
      modelPresent = true;
    } catch (error) {
      if (isAlreadyExistsOracleError(error)) {
        onnxLoaded = true;
        modelPresent = true;
      } else {
        console.warn("[adb] ONNX model load skipped/failed:", error instanceof Error ? error.message : error);
      }
    }
  }

  // Chunks mode: memory_chunks + vector index + Oracle Text index. The hybrid vector index path
  // (MEMORY_ITEMS_HVX_DDL + DBMS_HYBRID_VECTOR.SEARCH in memoryIndex.ts) has never run against
  // a real database and its search payload doesn't match the documented API yet, so it stays
  // off until it is fixed and tested end to end.
  const indexMode: "hvx" | "chunks" = "chunks";
  await execIgnoreExisting(conn, MEMORY_CHUNKS_FALLBACK_DDL);
  for (const ddl of MEMORY_CHUNKS_INDEXES_DDL) {
    await execIgnoreExisting(conn, ddl);
  }

  await conn.execute(
    `MERGE INTO memory_meta m
     USING (SELECT :key AS key, :val AS value FROM DUAL) src
     ON (m.key = src.key)
     WHEN MATCHED THEN UPDATE SET m.value = src.value, m.updated_at = SYSTIMESTAMP
     WHEN NOT MATCHED THEN INSERT (key, value, updated_at) VALUES (src.key, src.value, SYSTIMESTAMP)`,
    { key: ADB_INDEX_MODE_META_KEY, val: indexMode },
    { autoCommit: true }
  );
  await conn.execute(
    `MERGE INTO memory_meta m
     USING (SELECT :key AS key, :val AS value FROM DUAL) src
     ON (m.key = src.key)
     WHEN MATCHED THEN UPDATE SET m.value = src.value, m.updated_at = SYSTIMESTAMP
     WHEN NOT MATCHED THEN INSERT (key, value, updated_at) VALUES (src.key, src.value, SYSTIMESTAMP)`,
    { key: ADB_EMBED_MODEL_META_KEY, val: options.embedModel },
    { autoCommit: true }
  );
  await conn.commit();

  return { indexMode, onnxLoaded, modelPresent };
}
