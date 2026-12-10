import type { StateStore } from "./types";
import { nowSec } from "./util";

/** Key/value rows in the kv_state table, one namespace per integration. */
export class D1State implements StateStore {
  constructor(private readonly db: D1Database, private readonly ns: string) {}

  async get<T>(key: string): Promise<T | undefined> {
    const row = await this.db
      .prepare("SELECT value FROM kv_state WHERE ns = ?1 AND key = ?2")
      .bind(this.ns, key)
      .first<{ value: string }>();
    return row ? (JSON.parse(row.value) as T) : undefined;
  }

  async set(key: string, value: unknown): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO kv_state (ns, key, value, updated_at) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(ns, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .bind(this.ns, key, JSON.stringify(value), nowSec())
      .run();
  }

  async delete(key: string): Promise<void> {
    await this.db.prepare("DELETE FROM kv_state WHERE ns = ?1 AND key = ?2").bind(this.ns, key).run();
  }
}
