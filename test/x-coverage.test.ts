import { describe, expect, it, vi } from "vitest";
import type { QueryTarget } from "../src/domain/types";
import { xCoverage } from "../src/sources/x-coverage";
import { xProvider } from "../src/sources/x";
import { openDatabase, asD1 } from "./helpers/d1";

const HOUR = 3600000;
const windowOf = (a: number, b: number) => ({ start: new Date(a * HOUR), end: new Date(b * HOUR) });

describe("TwexAPI 检索覆盖", () => {
  it("按词记录连续窗口，跨任务保留重叠，新增词、规则变化和时间缺口不被跳过", async () => {
    const db = openDatabase();
    try {
      const id = (db.prepare("SELECT id FROM targets LIMIT 1").get() as { id: string }).id;
      const target: QueryTarget = { id, name: "Demo", kind: "keyword", query: "foo" };
      const c = xCoverage(asD1(db), {});
      await c.complete(target, ["foo", "bar"], windowOf(0,24));
      await c.complete(target, ["foo"], windowOf(5,29));
      expect(await c.start(target, ["foo"], windowOf(6,30))).toBe(28.5 * HOUR);
      expect(await c.start(target, ["foo","bar"], windowOf(6,30))).toBe(23.5 * HOUR);
      expect(await c.start(target, ["foo","new"], windowOf(6,30))).toBe(6 * HOUR);
      expect(await c.start({ ...target, matchMode: "all_words" }, ["foo"], windowOf(6,30))).toBe(6 * HOUR);
      expect(await c.start({ ...target, excludeTerms: ["new"] }, ["foo"], windowOf(6,30))).toBe(6 * HOUR);
      await c.complete(target, ["foo"], windowOf(33,34));
      expect(await c.start(target, ["foo"], windowOf(20,44))).toBe(20 * HOUR);
    } finally { db.close(); }
  });

  it("连续空页有游标时停止并标记，不能推进进度", async () => {
    let i = 0;
    const complete = vi.fn();
    const warnings: number[] = [];
    await xProvider.search({
      targets: [{ id: "1", name: "Demo", kind: "keyword", query: "foo\nbar" }],
      countryName: "Demo", apiKey: "dummy", window: windowOf(0,24), groupX: true,
      xCoverage: { start: async () => 0, complete },
      fetchImpl: async () => Response.json({ data: [], has_next_page: true, next_cursor: String(++i) }),
      onDiagnostic: d => { if (d.truncated) warnings.push(d.page); },
    });
    expect(i).toBe(2);
    expect(warnings).toEqual([0]);
    expect(complete).not.toHaveBeenCalled();
  });

  it("增量时间与游标绑定，写入失败不更新覆盖", async () => {
    const complete = vi.fn();
    const req = {
      targets: [{ id: "1", name: "Demo", kind: "keyword" as const, query: "foo" }],
      countryName: "Demo", apiKey: "dummy", window: windowOf(0,24),
      xCoverage: { start: async () => 2 * HOUR, complete },
      fetchImpl: async (_url: unknown, init?: RequestInit) => {
        expect(JSON.parse(String(init?.body)).searchTerms[0]).toContain("since_time:7200");
        return Response.json({ data: [], has_next_page: false });
      },
    };
    await expect(xProvider.search({ ...req, onPage: async () => { throw new Error("storage failed"); } })).rejects.toThrow();
    expect(complete).not.toHaveBeenCalled();
    await xProvider.search(req);
    expect(complete).toHaveBeenCalledOnce();
  });
});
