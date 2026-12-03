/** Plan 21: backup and archive to object storage. Shared between server and Monitor tab. */

export const STORAGE_JOB_KINDS = [
  "backup_db",
  "backup_volume",
  "backup_workspace",
  "prune",
  "restore_test",
  "archive_session",
  "restore_session",
  "backup_attachment",
  "backup_conversations",
  "backup_attachments",
  "adb_index_session",
  "adb_unindex_session",
  "adb_index_document",
  "adb_unindex_document",
  "adb_index_artifact",
  "adb_index_verification",
  "adb_reindex_all",
  "adb_export_history",
  "adb_rollup_usage",
  "adb_health_check"
] as const;
export type StorageJobKind = (typeof STORAGE_JOB_KINDS)[number];

/** `interactive` is for restores only, so they never wait behind a backup upload. */
export type StorageJobLane = "background" | "interactive";
export type StorageJobState = "queued" | "running" | "done" | "failed";

export type StorageBackend = "off" | "fs" | "oci";

export interface StorageJobRecord {
  id: string;
  kind: StorageJobKind;
  target: string | null;
  lane: StorageJobLane;
  state: StorageJobState;
  attempts: number;
  nextAttemptAt: string;
  lastError: string | null;
  /** What the job produced, e.g. `{ key, size }` for an upload. */
  result: Record<string, unknown> | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface StorageStatusResponse {
  backend: StorageBackend;
  /** Bucket name (oci) or folder (fs); null when off. */
  location: string | null;
  /**
   * `sizeBytes` is the database copy; `setSizeBytes` (plan 26) the newest copy of every part
   * (database, volumes, workspace folders), i.e. what one full backup takes in the bucket.
   */
  lastBackup: { finishedAt: string; key: string; sizeBytes: number; setSizeBytes?: number } | null;
  /** When the next nightly backup is due (server time). Null when off. */
  nextBackupAt: string | null;
  counts: Record<StorageJobState, number>;
  /** Most recent failed jobs, newest first. */
  failed: Array<Pick<StorageJobRecord, "id" | "kind" | "target" | "attempts" | "lastError" | "finishedAt">>;
  /** Set when the last attempt of a still-retrying job failed. */
  lastError: string | null;
  /** Bucket total from the last upload's size check, against the cap. Null until measured. */
  usage: { bytes: number; capBytes: number; measuredAt: string } | null;
}

export interface StorageBackupNowResponse {
  job: StorageJobRecord;
}
