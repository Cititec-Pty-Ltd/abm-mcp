import { generateKeyPairSync } from 'node:crypto';
import { vi } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { loadConfig } from '../config.js';
import { setFetchForTests } from '../org.js';
import { buildRegistry, resetRegistryForTests } from '../registry.js';

/** Throwaway P-256 keys, made once per test run. */
export const KEY_A = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
export const KEY_B = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
export const pemOf = (k: typeof KEY_A) => k.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
export const b64Pem = (k: typeof KEY_A) => Buffer.from(pemOf(k)).toString('base64');

export const CLIENT_A = 'BUSINESSAPI.11111111-1111-1111-1111-111111111111';
export const CLIENT_B = 'BUSINESSAPI.22222222-2222-2222-2222-222222222222';
export const KID_A = 'aaaaaaaa-0000-0000-0000-000000000001';
export const KID_B = 'bbbbbbbb-0000-0000-0000-000000000002';

/** Two fake organisations. */
export function twoOrgEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    ABM_ORGS: 'alpha,bravo-co',
    ABM_ALPHA_CLIENT_ID: CLIENT_A,
    ABM_ALPHA_KEY_ID: KID_A,
    ABM_ALPHA_PRIVATE_KEY: b64Pem(KEY_A),
    ABM_ALPHA_LABEL: 'Alpha Pty',
    ABM_ALPHA_AUTOTASK_ID: '101',
    ABM_BRAVO_CO_CLIENT_ID: CLIENT_B,
    ABM_BRAVO_CO_KEY_ID: KID_B,
    ABM_BRAVO_CO_PRIVATE_KEY: pemOf(KEY_B).replace(/\n/g, '\\n'),
    ABM_TIME_ZONE: 'Australia/Sydney',
    ...extra,
  };
}

export function useRegistry(env: Record<string, string> = twoOrgEnv()): void {
  resetRegistryForTests(buildRegistry(loadConfig(env)));
}

export function textOf(result: CallToolResult): string {
  const block = result.content?.[0];
  if (!block || block.type !== 'text') throw new Error(`Expected a text block, got: ${JSON.stringify(block)}`);
  return block.text;
}

/** The JSON inside an <abm-data> block (or the whole text when unwrapped). */
export function dataOf(result: CallToolResult): any {
  const text = textOf(result);
  const m = /^<abm-data org="[^"]*">\n([\s\S]*)\n<\/abm-data>\n/.exec(text);
  return JSON.parse(m ? m[1] : text);
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

export const API = 'api-business.apple.com';

export type Route = (url: URL, init: RequestInit, org: string) => Response | Promise<Response>;

/** Which organisation a call is for: the token says (tok-alpha-N, tok-bravo-co-N). */
function orgOf(init: RequestInit): string {
  const auth = String((init.headers as Record<string, string> | undefined)?.Authorization ?? '');
  const m = /^Bearer tok-(.+)-\d+$/.exec(auth);
  return m ? m[1] : '';
}

/**
 * A fake Apple. The token endpoint answers tok-<org>-<n> (by client ID) unless a route
 * overrides "token". Other routes are keyed "<org> <METHOD> <path>" or "<METHOD> <path>"
 * (any org). Unrouted requests fail the test.
 */
export function fakeApple(routes: Record<string, Route | Response>) {
  const calls: { org: string; method: string; path: string; url: URL; init: RequestInit }[] = [];
  const issued: Record<string, number> = {};
  const fn = vi.fn(async (u: string, init: RequestInit) => {
    const url = new URL(u);
    const method = init.method ?? 'GET';
    if (url.host === 'account.apple.com') {
      const body = new URLSearchParams(String(init.body));
      const org = body.get('client_id') === CLIENT_A ? 'alpha' : body.get('client_id') === CLIENT_B ? 'bravo-co' : '?';
      calls.push({ org, method, path: 'token', url, init });
      const route = routes[`${org} token`] ?? routes.token;
      if (route instanceof Response) return route.clone();
      if (route) return route(url, init, org);
      issued[org] = (issued[org] ?? 0) + 1;
      return json({ access_token: `tok-${org}-${issued[org]}`, token_type: 'Bearer', expires_in: 3600 });
    }
    const org = orgOf(init);
    calls.push({ org, method, path: url.pathname, url, init });
    const route = routes[`${org} ${method} ${url.pathname}`] ?? routes[`${method} ${url.pathname}`] ?? routes[`${url.host}${url.pathname}`];
    if (route === undefined) throw new Error(`Unrouted request: ${org} ${method} ${url.host}${url.pathname}`);
    if (route instanceof Response) return route.clone();
    return route(url, init, org);
  });
  setFetchForTests(fn as never);
  const apiCalls = (org?: string) => calls.filter((c) => c.path !== 'token' && (!org || c.org === org));
  const tokenCalls = (org?: string) => calls.filter((c) => c.path === 'token' && (!org || c.org === org));
  return { fn, calls, apiCalls, tokenCalls };
}

export function device(serial: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'orgDevices',
    id: serial,
    attributes: {
      serialNumber: serial,
      deviceModel: 'MacBook Air 13-inch (M3)',
      productFamily: 'Mac',
      productType: 'Mac15,12',
      deviceCapacity: '256GB',
      color: 'MIDNIGHT',
      orderNumber: 'ORD-1001',
      orderDateTime: '2026-03-01T00:00:00Z',
      purchaseSourceType: 'RESELLER',
      purchaseSourceId: '1234567',
      status: 'ASSIGNED',
      addedToOrgDateTime: '2026-03-02T01:00:00Z',
      updatedDateTime: '2026-03-02T01:00:00Z',
      imei: [],
      wifiMacAddress: 'aa:bb:cc:dd:ee:ff',
      ...over,
    },
  };
}

export function list(data: unknown[], next?: string, total = data.length): Response {
  return json({
    data,
    links: { self: 'https://api-business.apple.com/v1/x', ...(next ? { next } : {}) },
    meta: { paging: { total, limit: 100, ...(next ? { nextCursor: 'CUR2' } : {}) } },
  });
}
