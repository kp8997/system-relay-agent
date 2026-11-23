import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

export interface RelayDatabase {
  isHealthy(): boolean;
  close(): void;
}

export function createDatabase(dbPath: string): RelayDatabase {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    INSERT OR IGNORE INTO schema_meta (key, value) VALUES ('schema_version', '1');
  `);

  return {
    isHealthy(): boolean {
      try {
        db.prepare("SELECT 1").get();
        return true;
      } catch {
        return false;
      }
    },
    close(): void {
      if (db.open) {
        db.close();
      }
    }
  };
}
