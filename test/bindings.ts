import { DatabaseSync } from "node:sqlite";
import type { Database, Statement, Bindings } from "../src/database.js";

class Prepared implements Statement {
  constructor(
    readonly db: DatabaseSync,
    readonly sql: string,
    readonly args: (string | number | null)[] = [],
  ) {}
  bind(...values: (string | number | null)[]) {
    return new Prepared(this.db, this.sql, values);
  }
  rows<T>() {
    return this.db.prepare(this.sql).all(...this.args) as T[];
  }
  async all<T>() {
    return { results: this.rows<T>() };
  }
  async first<T>() {
    return this.rows<T>()[0] ?? null;
  }
  async run() {
    return this.db.prepare(this.sql).run(...this.args);
  }
}
export function localBindings() {
  const sqlite = new DatabaseSync(":memory:"),
    objects = new Map<string, ArrayBuffer>();
  sqlite.exec("PRAGMA foreign_keys=ON");
  const DB: Database = {
    prepare(sql) {
      return new Prepared(sqlite, sql);
    },
    async batch<T>(statements: Statement[]) {
      sqlite.exec("BEGIN");
      try {
        const results = statements.map((statement) => ({ results: (statement as Prepared).rows<T>() }));
        sqlite.exec("COMMIT");
        return results;
      } catch (e) {
        sqlite.exec("ROLLBACK");
        throw e;
      }
    },
  };
  const env: Bindings = {
    DB,
    STORAGE_WORKER_SECRET: crypto.randomUUID(),
    ASSETS: {
      async put(key, bytes) {
        objects.set(key, bytes.slice(0));
      },
      async get(key) {
        const value = objects.get(key);
        return value
          ? {
              async arrayBuffer() {
                return value.slice(0);
              },
            }
          : null;
      },
      async delete(key) {
        objects.delete(key);
      },
    },
  };
  return { env, sqlite, objects };
}
