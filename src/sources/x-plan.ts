import { buildXQuery, clauseForTerm, MAX_QUERY_CHARS } from "../domain/batch";
import { searchParts, termsOf } from "../domain/terms";
import type { QueryTarget, SearchRequest } from "../domain/types";

const encoder = new TextEncoder();

export interface XGroup {
  target: QueryTarget;
  terms: string[];
  query: string;
  // Keep offsets in original terms so progress and per-term fallback use the same units.
  start: number;
  end: number;
}

export function planX(request: Pick<SearchRequest, "targets" | "window" | "excludeRetweets" | "groupX">): XGroup[] {
  const groups: XGroup[] = [];
  let offset = 0;
  for (const target of request.targets) {
    const mode = target.matchMode ?? "phrase";
    const limit = !request.groupX || target.kind === "handle" ? 1
      : mode === "phrase" ? 5 : mode === "all_words" ? 3 : 1;
    const seen = new Set<string>();
    let start = offset;
    let terms: string[] = [];
    const build = (items: string[]) => buildXQuery(target, items, request.window, request);
    function flush() {
      if (terms.length) groups.push({ target, terms, query: build(terms), start, end: offset });
      terms = [];
      start = offset;
    }
    for (const term of termsOf(target)) {
      const key = mode === "all_words" && target.kind !== "handle"
        ? JSON.stringify(searchParts(target, term).sort()) : term;
      if (seen.has(key) || !clauseForTerm(target, term)) {
        offset++;
        continue;
      }
      seen.add(key);
      if (terms.length && (terms.length >= limit || encoder.encode(build([...terms, term])).length > MAX_QUERY_CHARS)) flush();
      terms.push(term);
      offset++;
    }
    flush();
  }
  return groups;
}
