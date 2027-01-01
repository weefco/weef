// Hermes's session store, read only; it records every call as the call ends, so a session's use is known while a round still works.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Used } from "@weefco/weef";

export type Bill = {
  readonly input: number; readonly output: number; readonly cached: number; readonly replies: number; readonly calls: number;
  /** In dollars. A session that a subscription pays for costs 0. */
  readonly cost?: number;
  readonly model?: string; readonly provider?: string; readonly lastAtMs?: number; readonly doing?: string;
};

const BUSY_MS = 500;

/** Hermes's store, to be read only, or nothing where there is none. The SQLite of macOS opens a WAL database with `readOnly`
 *  and then fails its first read while no process holds it open, so that read is made here, and `query_only` takes over. */
function opened(path: string): DatabaseSync | undefined {
  if (!existsSync(path)) return undefined;
  const db = new DatabaseSync(path, { readOnly: true, timeout: BUSY_MS });
  try {
    db.prepare("PRAGMA user_version").get();
    return db;
  } catch (cause) {
    db.close();
    if (!(cause instanceof Error) || !/unable to open database file/u.test(cause.message)) throw cause;
  }
  const second = new DatabaseSync(path, { timeout: BUSY_MS });
  second.exec("PRAGMA query_only = 1");
  return second;
}

/** What each session has cost so far. One that the store does not have is left out, and all are when there is no store
 *  or it has another shape: Hermes owns it and may change it. */
export function billsOf(home: string, sessions: readonly string[]): ReadonlyMap<string, Bill> {
  const path = join(home, "state.db");
  if (sessions.length === 0) return new Map();
  let db: DatabaseSync | undefined;
  try {
    db = opened(path);
    if (db === undefined) return new Map();
    const rows = db.prepare(`SELECT id, input_tokens, output_tokens, cache_read_tokens, api_call_count, tool_call_count,
      COALESCE(actual_cost_usd, estimated_cost_usd) AS cost, model, billing_provider, last_activity_at, last_activity_description
      FROM sessions WHERE id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(sessions));
    return new Map(rows.map((row) => {
      const number = (name: string): number => Number(row[name] ?? 0);
      const said = (name: string): string | undefined => typeof row[name] === "string" && row[name] !== "" ? row[name] : undefined;
      const [model, provider, doing] = [said("model"), said("billing_provider"), said("last_activity_description")];
      return [String(row["id"]), {
        input: number("input_tokens"), output: number("output_tokens"), cached: number("cache_read_tokens"),
        replies: number("api_call_count"), calls: number("tool_call_count"),
        ...(row["cost"] === null ? {} : { cost: number("cost") }), ...(model === undefined ? {} : { model }), ...(provider === undefined ? {} : { provider }),
        ...(row["last_activity_at"] === null ? {} : { lastAtMs: number("last_activity_at") * 1000 }), ...(doing === undefined ? {} : { doing }),
      }];
    }));
  } catch {
    return new Map();
  } finally {
    db?.close();
  }
}

/** What a session has used so far. Nothing when the store does not say, which another build of Hermes may not. */
export function usedBy(session: string, home: string): Used | undefined {
  const file = join(home, "state.db");
  try {
    const db = opened(file);
    if (db === undefined) return undefined;
    try {
      return db.prepare(`SELECT COALESCE(input_tokens, 0) + COALESCE(cache_write_tokens, 0) AS input, COALESCE(input_tokens, 0) + COALESCE(cache_read_tokens, 0) + COALESCE(cache_write_tokens, 0)
        + COALESCE(output_tokens, 0) AS "all" FROM sessions WHERE id = ?`).get(session) as Used | undefined;
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}
