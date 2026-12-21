export const MAX_BULK_DELETE = 100;
export const DELETE_MATCHING_CHUNK_SIZE = 80;
export const MAX_MATCHING_DELETE_PER_CALL = 400;

export function parseDeleteIds(value: unknown, action = "删除"): string[] {
  if (!Array.isArray(value)) throw new Error("ids 必须是数组");
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string" || !item.trim()) throw new Error("ids 里的每一项都必须是记录 id");
    const id = item.trim();
    if (id.length > 80) throw new Error("记录 id 无效");
    if (seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
  }
  if (unique.length === 0) throw new Error(`请选择要${action}的记录`);
  if (unique.length > MAX_BULK_DELETE) throw new Error(`一次最多删除 ${MAX_BULK_DELETE} 条`);
  return unique;
}

/** 把记录标成已删除，保留 dedupe_key。返回实际隐藏的行数。 */
export async function hideRecords(db: D1Database, ids: string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const marks = ids.map(() => "?").join(",");
  const result = await db.prepare(
    `UPDATE records SET deleted_at = ? WHERE deleted_at IS NULL AND id IN (${marks})`,
  ).bind(new Date().toISOString(), ...ids).run();
  return result.meta.changes ?? 0;
}

/**
 * 按列表同一套 WHERE 分批软删除，避免大表一次更新触发 D1 资源上限。
 * 调用方必须已经包含 deleted_at IS NULL。
 */
export async function hideRecordsMatching(
  db: D1Database,
  where: string,
  binds: Array<string | number>,
  options: { chunkSize?: number; maxRows?: number } = {},
): Promise<{ deleted: number; hasMore: boolean }> {
  if (!where.includes("deleted_at IS NULL")) throw new Error("筛选条件无效");
  const chunkSize = Math.max(1, Math.min(DELETE_MATCHING_CHUNK_SIZE, options.chunkSize ?? DELETE_MATCHING_CHUNK_SIZE));
  const maxRows = Math.max(1, options.maxRows ?? MAX_MATCHING_DELETE_PER_CALL);
  const stamp = new Date().toISOString();
  let deleted = 0;

  while (deleted < maxRows) {
    const limit = Math.min(chunkSize, maxRows - deleted);
    const rows = await db.prepare(
      `SELECT id FROM records WHERE ${where} LIMIT ?`,
    ).bind(...binds, limit).all<{ id: string }>();
    const ids = rows.results.map((row) => row.id);
    if (ids.length === 0) return { deleted, hasMore: false };
    const marks = ids.map(() => "?").join(",");
    const result = await db.prepare(
      `UPDATE records SET deleted_at = ? WHERE deleted_at IS NULL AND id IN (${marks})`,
    ).bind(stamp, ...ids).run();
    const changes = result.meta.changes ?? 0;
    deleted += changes;
    if (ids.length < limit || changes === 0) return { deleted, hasMore: false };
  }

  const extra = await db.prepare(
    `SELECT id FROM records WHERE ${where} LIMIT 1`,
  ).bind(...binds).first<{ id: string }>();
  return { deleted, hasMore: Boolean(extra) };
}
