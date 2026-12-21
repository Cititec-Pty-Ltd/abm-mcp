import type { Params } from '../org.js';
import type { Ctx } from './spec.js';
import { arr, obj } from './shared.js';
import type { Obj } from './shared.js';

/** Apple's API is JSON:API: { data, links: { next }, meta: { paging: { nextCursor, total } } }. */

export interface Resource {
  id: string;
  type?: string;
  attributes: Obj;
  relationships: Obj;
}

export function resource(value: unknown): Resource {
  const o = obj(value);
  return { id: typeof o.id === 'string' ? o.id : String(o.id ?? ''), type: typeof o.type === 'string' ? o.type : undefined, attributes: obj(o.attributes), relationships: obj(o.relationships) };
}

export function resources(doc: unknown): Resource[] {
  return arr(obj(doc).data).map(resource);
}

export function nextLink(doc: unknown): string | undefined {
  const next = obj(obj(doc).links).next;
  return typeof next === 'string' && next ? next : undefined;
}

export function nextCursor(doc: unknown): string | undefined {
  const c = obj(obj(obj(doc).meta).paging).nextCursor;
  return typeof c === 'string' && c ? c : undefined;
}

export function total(doc: unknown): number | undefined {
  const t = obj(obj(obj(doc).meta).paging).total;
  return typeof t === 'number' ? t : undefined;
}

export interface Page {
  items: Resource[];
  /** Cursor for the next call, when more is left. */
  nextCursor?: string;
  total?: number;
  /** Stopped at maxItems or maxPages with more left. */
  more: boolean;
}

/**
 * Reads up to `maxItems` resources, following `links.next` (checked to be on the same API
 * host) for at most `maxPages` pages. `pageSize` is Apple's `limit` (at most 1000).
 */
export async function collect(ctx: Ctx, path: string, params: Params, maxItems: number, maxPages = 20, pageSize = 1000): Promise<Page> {
  const items: Resource[] = [];
  let doc = await ctx.get(path, [...params, ['limit', Math.min(pageSize, Math.max(1, maxItems))]]);
  const first = doc;
  let pages = 1;
  for (;;) {
    items.push(...resources(doc));
    const link = nextLink(doc);
    if (!link || items.length >= maxItems || pages >= maxPages) {
      const more = Boolean(link) || items.length > maxItems;
      return { items: items.slice(0, maxItems), nextCursor: items.length <= maxItems ? nextCursor(doc) : undefined, total: total(first), more };
    }
    doc = await ctx.get(link);
    pages++;
  }
}
