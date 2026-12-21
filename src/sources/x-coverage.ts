import type { QueryTarget, TimeWindow } from "../domain/types";

const OVERLAP_MS = 30 * 60 * 1000;

export interface XCoverage {
  start(target: QueryTarget, terms: string[], window: TimeWindow): Promise<number>;
  complete(target: QueryTarget, terms: string[], window: TimeWindow): Promise<void>;
}

// A shorter manual run must never bridge an uncovered gap in a longer scheduled window.
export function xCoverage(db: D1Database, filters: unknown): XCoverage {
  const signatures = new Map<QueryTarget, Promise<string>>();
  function signature(t: QueryTarget) {
    let result = signatures.get(t);
    if (!result) {
      const input = JSON.stringify([t.kind, t.matchMode, t.caseSensitive, t.excludeTerms, t.description, filters]);
      result = crypto.subtle.digest("SHA-256", new TextEncoder().encode(input)).then(bytes =>
        Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join(""));
      signatures.set(t, result);
    }
    return result;
  }

  return {
    async start(target, terms, window) {
      const since = window.start.getTime();
      const until = window.end.getTime();
      const row = await db.prepare(
        `SELECT COUNT(*) AS covered, MIN(until_ms) AS watermark FROM x_term_coverage
         WHERE target_id = ? AND rules = ? AND since_ms <= ? AND until_ms > ? AND until_ms <= ?
         AND term IN (${terms.map(() => "?").join(",")})`,
      ).bind(target.id, await signature(target), since, since, until, ...terms)
        .first<{ covered: number; watermark: number }>();
      return row?.covered === terms.length ? Math.max(since, row.watermark - OVERLAP_MS) : since;
    },
    async complete(target, terms, window) {
      const rules = await signature(target);
      await db.batch(terms.map(term => db.prepare(
        `INSERT INTO x_term_coverage (target_id, term, rules, since_ms, until_ms) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(target_id, term) DO UPDATE SET
           since_ms = CASE WHEN rules = excluded.rules AND until_ms >= excluded.since_ms
                       THEN MIN(since_ms, excluded.since_ms) ELSE excluded.since_ms END,
           until_ms = excluded.until_ms, rules = excluded.rules
         WHERE excluded.until_ms >= until_ms OR rules != excluded.rules`,
      ).bind(target.id, term, rules, window.start.getTime(), window.end.getTime())));
    },
  };
}
