import { randomUUID, sign } from 'node:crypto';
import { fetch as undiciFetch } from 'undici';
import { SCOPES } from './config.js';
import type { OrgConfig } from './config.js';
import { fetchWithRateLimitRetry, sleep } from './rate-limit.js';
import type { FetchFn } from './rate-limit.js';
import { logger } from './utils/logger.js';

/**
 * One Apple Business Manager organisation: its own client assertion, access-token cache,
 * pacing, time limits and failure memory, so a slow or broken organisation never holds up
 * another one. Requests go only to fixed /v1/ paths that tools build, to a `links.next`
 * URL on the same API host, or (without credentials) to an activity's presigned CSV link.
 */

export const TOKEN_URL = 'https://account.apple.com/auth/oauth2/token';
export const ASSERTION_AUDIENCE = 'https://account.apple.com/auth/oauth2/v2/token';

export type ErrorKind =
  | 'auth_failed'
  | 'forbidden'
  | 'not_found'
  | 'rate_limited'
  | 'timed_out'
  | 'unreachable'
  | 'rejected'
  | 'bad_response';

export class AbmError extends Error {
  constructor(
    readonly org: string,
    readonly kind: ErrorKind,
    detail: string,
    readonly httpStatus?: number,
    readonly retryAfterSeconds?: number
  ) {
    super(`[${org}] ${kind}: ${detail}`);
  }
}

/** Limits per organisation. A mutable object so tests can shorten them. */
export const LIMITS = {
  /** Per-request timeout. */
  requestTimeoutMs: 20_000,
  /** Budget for all requests of one tool call against one organisation. */
  callBudgetMs: 60_000,
  /** Requests in flight at once, per organisation. Apple publishes no limit: stay gentle. */
  maxConcurrent: 2,
  /** Minimum gap between request starts, per organisation (about 4 a second). */
  minGapMs: 250,
  /** Lifetime of a client assertion (Apple allows up to 180 days; a short one is safer). */
  assertionLifetimeS: 600,
  /** A refused API account is not tried again for this long. */
  authFailedHoldMs: 10 * 60_000,
  /** After this many network, timeout or 5xx failures in a row ... */
  unreachableAfter: 5,
  /** ... the organisation is not tried for this long. */
  unreachableHoldMs: 2 * 60_000,
  /** Largest activity log CSV read, in bytes. */
  maxDownloadBytes: 5_000_000,
};
/** Largest response body read, in characters. */
const MAX_BODY_CHARS = 30_000_000;
const DEFAULT_RETRY_AFTER_SECONDS = 60;

let fetchOverride: FetchFn | undefined;
/** Tests replace the network with a fake fetch. */
export function setFetchForTests(fn?: FetchFn): void {
  fetchOverride = fn;
}
const doFetch: FetchFn = (url, init) => (fetchOverride ?? (undiciFetch as unknown as FetchFn))(url, init);

let clock = () => Date.now();
/** The current time as the organisations see it (tests can move it). */
export function now(): number {
  return clock();
}
/** Tests move time. */
export function setClockForTests(fn?: () => number): void {
  clock = fn ?? (() => Date.now());
}

/** Query parameters in order. */
export type Params = [string, string | number][];

export interface RequestOptions {
  /** Absolute time (ms) after which no further request is started. */
  deadline?: number;
}

interface Hold {
  kind: 'auth_failed' | 'unreachable';
  until: number;
  reason: string;
}

export interface OrgState {
  name: string;
  hold?: { kind: string; secondsLeft: number; reason: string };
  tokenExpiresInSeconds?: number;
  consecutiveFailures: number;
}

/** A tiny semaphore with a minimum gap between starts. */
class Pacer {
  private active = 0;
  private queue: (() => void)[] = [];
  private nextStart = 0;

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= LIMITS.maxConcurrent) await new Promise<void>((resolve) => this.queue.push(resolve));
    this.active++;
    try {
      const t = clock();
      const wait = Math.max(0, this.nextStart - t);
      this.nextStart = Math.max(t, this.nextStart) + LIMITS.minGapMs;
      if (wait > 0) await sleep(wait);
      return await fn();
    } finally {
      this.active--;
      this.queue.shift()?.();
    }
  }
}

const b64url = (data: Buffer | string) => Buffer.from(data).toString('base64url');

/** The ES256 client assertion Apple exchanges for an access token. */
export function buildClientAssertion(config: OrgConfig, issuedAtMs: number): string {
  const iat = Math.floor(issuedAtMs / 1000);
  const header = { alg: 'ES256', kid: config.keyId, typ: 'JWT' };
  const payload = {
    sub: config.clientId,
    iss: config.clientId,
    aud: ASSERTION_AUDIENCE,
    iat,
    exp: iat + LIMITS.assertionLifetimeS,
    jti: randomUUID(),
  };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const signature = sign('sha256', Buffer.from(input), { key: config.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${input}.${b64url(signature)}`;
}

/** Apple's error body: { errors: [{ code, title, detail }] }, as one short line. */
export function appleErrorDetail(text: string | undefined): string {
  if (!text) return '';
  try {
    const parsed = JSON.parse(text) as { errors?: { code?: unknown; title?: unknown; detail?: unknown }[] };
    const parts = (Array.isArray(parsed.errors) ? parsed.errors : [])
      .slice(0, 3)
      .map((e) => [e?.code, e?.detail ?? e?.title].filter((x) => typeof x === 'string' && x).join(': '))
      .filter(Boolean);
    // eslint-disable-next-line no-control-regex
    return parts.join('; ').replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, 400);
  } catch {
    return '';
  }
}

export class AbmOrg {
  private token?: { value: string; expiresAt: number };
  private tokenRequest?: Promise<string>;
  private hold?: Hold;
  private failures = 0;
  private readonly pacer = new Pacer();
  private readonly cache = new Map<string, { at: number; value: unknown }>();
  readonly apiBase: string;

  constructor(readonly config: OrgConfig) {
    this.apiBase = SCOPES[config.scope].apiBase;
  }

  get name(): string {
    return this.config.name;
  }

  state(): OrgState {
    const t = clock();
    const hold = this.hold && this.hold.until > t ? this.hold : undefined;
    return {
      name: this.name,
      ...(hold ? { hold: { kind: hold.kind, secondsLeft: Math.ceil((hold.until - t) / 1000), reason: hold.reason } } : {}),
      ...(this.token ? { tokenExpiresInSeconds: Math.max(0, Math.floor((this.token.expiresAt - t) / 1000)) } : {}),
      consecutiveFailures: this.failures,
    };
  }

  /** Removes this organisation's token and any JWT or bearer value from text that leaves the server. */
  scrub(text: string): string {
    let out = text;
    const token = this.token?.value;
    if (token && token.length >= 8) out = out.split(token).join('[REDACTED]');
    return out
      .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
      .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
      .replace(/("?(access_token|client_assertion|token|private_key|signature)"?\s*[:=]\s*"?)[^"&\s,}]+/gi, '$1[REDACTED]')
      .replace(/([?&](X-Amz-[A-Za-z-]+|Signature|sig|token)=)[^&\s"]+/gi, '$1[REDACTED]');
  }

  private checkHold(): void {
    if (!this.hold) return;
    const t = clock();
    if (this.hold.until <= t) {
      this.hold = undefined;
      return;
    }
    const secs = Math.ceil((this.hold.until - t) / 1000);
    throw new AbmError(this.name, this.hold.kind, `${this.hold.reason} Not tried again for ${secs} s.`);
  }

  private noteSuccess(): void {
    this.failures = 0;
  }

  /** Network, timeout or 5xx failure. */
  private noteFailure(reason: string): void {
    this.failures++;
    if (this.failures >= LIMITS.unreachableAfter) {
      this.hold = { kind: 'unreachable', until: clock() + LIMITS.unreachableHoldMs, reason: `${this.failures} failures in a row (last: ${reason}).` };
      logger.warn('ABM organisation marked unreachable', { org: this.name, failures: this.failures });
    }
  }

  private remaining(deadline?: number): number {
    const end = deadline ?? clock() + LIMITS.callBudgetMs;
    const left = end - clock();
    if (left <= 0) throw new AbmError(this.name, 'timed_out', `the call ran out of time (${LIMITS.callBudgetMs / 1000} s) before it finished.`);
    return Math.min(LIMITS.requestTimeoutMs, left);
  }

  private describeNetworkError(err: unknown): { kind: ErrorKind; detail: string } {
    const e = err as Error & { cause?: { code?: string; message?: string } };
    if (e.name === 'TimeoutError' || e.name === 'AbortError') return { kind: 'timed_out', detail: `no answer within ${LIMITS.requestTimeoutMs / 1000} s.` };
    const code = e.cause?.code ?? '';
    const detail = this.scrub(`${e.cause?.message ?? e.message}`).slice(0, 200);
    return { kind: 'unreachable', detail: `connection failed (${code || e.name}: ${detail}).` };
  }

  /** A valid access token; one token request at a time per organisation. */
  async getToken(deadline?: number): Promise<string> {
    this.checkHold();
    if (this.token && this.token.expiresAt - 60_000 > clock()) return this.token.value;
    this.tokenRequest ??= this.requestToken(deadline).finally(() => {
      this.tokenRequest = undefined;
    });
    return this.tokenRequest;
  }

  private async requestToken(deadline?: number): Promise<string> {
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: this.config.clientId,
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      client_assertion: buildClientAssertion(this.config, clock()),
      scope: SCOPES[this.config.scope].oauthScope,
    }).toString();
    this.remaining(deadline);
    let res: Response;
    let text: string;
    try {
      res = await this.pacer.run(() =>
        doFetch(TOKEN_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
          body,
          redirect: 'error',
          signal: AbortSignal.timeout(this.remaining(deadline)),
        })
      );
      text = await res.text();
    } catch (err) {
      if (err instanceof AbmError) throw err;
      const { kind, detail } = this.describeNetworkError(err);
      this.noteFailure(detail);
      throw new AbmError(this.name, kind, `token request ${detail}`);
    }
    if (res.status === 400 || res.status === 401 || res.status === 403) {
      // Never retried: a refused account stays refused, and repeated tries look like an attack.
      let oauthError = '';
      try {
        const e = JSON.parse(text) as { error?: unknown };
        if (typeof e.error === 'string' && /^[a-z_]{1,40}$/.test(e.error)) oauthError = ` (${e.error})`;
      } catch {
        // not JSON
      }
      const reason =
        `Apple refused the API account (HTTP ${res.status}${oauthError}). Check the client ID, key ID and private key, ` +
        'and that the API account and its key are still active in Apple Business Manager.';
      this.hold = { kind: 'auth_failed', until: clock() + LIMITS.authFailedHoldMs, reason };
      logger.warn('ABM token refused', { org: this.name, status: res.status });
      throw new AbmError(this.name, 'auth_failed', reason, res.status);
    }
    if (res.status === 429) {
      throw new AbmError(this.name, 'rate_limited', 'the token request was rate-limited.', 429, DEFAULT_RETRY_AFTER_SECONDS);
    }
    if (!res.ok) {
      const detail = `token request failed: HTTP ${res.status}.`;
      if (res.status >= 500) this.noteFailure(detail);
      throw new AbmError(this.name, res.status >= 500 ? 'unreachable' : 'bad_response', detail, res.status);
    }
    let parsed: { access_token?: unknown; expires_in?: unknown };
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new AbmError(this.name, 'bad_response', 'the token answer is not JSON.', res.status);
    }
    if (typeof parsed.access_token !== 'string' || !parsed.access_token) {
      throw new AbmError(this.name, 'bad_response', 'the token answer has no access_token.', res.status);
    }
    const lifetime = typeof parsed.expires_in === 'number' && parsed.expires_in > 0 ? parsed.expires_in : 3600;
    // Refreshed 60 s before expiry; a very short lifetime is used for half its length.
    const usable = lifetime > 120 ? lifetime * 1000 : (lifetime * 1000) / 2 + 60_000;
    this.token = { value: parsed.access_token, expiresAt: clock() + usable };
    this.noteSuccess();
    return parsed.access_token;
  }

  /** A full API URL from a /v1/ path, or a `links.next` URL checked to be on this organisation's API host. */
  apiUrl(pathOrUrl: string, params: Params = []): URL {
    let url: URL;
    if (pathOrUrl.startsWith('/v1/')) url = new URL(`${this.apiBase}${pathOrUrl}`);
    else {
      try {
        url = new URL(pathOrUrl);
      } catch {
        throw new Error(`Bad path: ${pathOrUrl.slice(0, 80)}`);
      }
      if (url.origin !== this.apiBase || !url.pathname.startsWith('/v1/')) throw new Error('A next-page link points outside the Apple API.');
    }
    // Checked after URL parsing, which folds "/v1/../x" into "/x".
    if (url.origin !== this.apiBase || !url.pathname.startsWith('/v1/') || /%2e%2e|%2f/i.test(url.pathname)) throw new Error('Bad path.');
    for (const [k, v] of params) url.searchParams.append(k, String(v));
    return url;
  }

  /** GET a JSON:API document from a /v1/ path or a same-host `links.next` URL. */
  get<T = unknown>(pathOrUrl: string, params: Params = [], opts: RequestOptions = {}): Promise<T> {
    return this.send<T>('GET', this.apiUrl(pathOrUrl, params), undefined, opts);
  }

  /** POST a JSON:API document (never retried on 429: a throttled write may have run). */
  post<T = unknown>(path: string, body: unknown, opts: RequestOptions = {}): Promise<T> {
    if (!path.startsWith('/v1/')) throw new Error(`Bad path: ${path}`);
    return this.send<T>('POST', this.apiUrl(path), JSON.stringify(body), opts);
  }

  /** A cached GET (MDM server names), kept for `ttlMs`. */
  async cachedGet<T = unknown>(path: string, params: Params, opts: RequestOptions, ttlMs = 5 * 60_000): Promise<T> {
    const key = this.apiUrl(path, params).toString();
    const hit = this.cache.get(key);
    if (hit && clock() - hit.at < ttlMs) return hit.value as T;
    const value = await this.get<T>(path, params, opts);
    this.cache.set(key, { at: clock(), value });
    return value;
  }

  private async send<T>(method: 'GET' | 'POST', url: URL, payload: string | undefined, opts: RequestOptions): Promise<T> {
    const label = `${method} ${url.pathname}`;
    for (let attempt = 0; ; attempt++) {
      const token = await this.getToken(opts.deadline);
      this.remaining(opts.deadline);
      const end = opts.deadline ?? clock() + LIMITS.callBudgetMs;
      let result;
      let body: { text?: string; error?: unknown } = {};
      try {
        // The body is read before the pacer slot is given back, so slow bodies count
        // against the per-organisation concurrency limit.
        result = await this.pacer.run(async () => {
          const r = await fetchWithRateLimitRetry(
            doFetch,
            url.toString(),
            `${this.name} ${label}`,
            method === 'GET',
            () => ({
              method,
              headers: {
                Authorization: `Bearer ${token}`,
                Accept: 'application/json',
                ...(payload !== undefined ? { 'Content-Type': 'application/json' } : {}),
              },
              ...(payload !== undefined ? { body: payload } : {}),
              redirect: 'error',
              signal: AbortSignal.timeout(this.remaining(end)),
            }),
            (delayMs) => clock() + delayMs < end - 1000
          );
          const length = Number(r.res.headers.get('content-length') ?? '0');
          if (r.body !== undefined) body = { text: r.body };
          else if (length <= MAX_BODY_CHARS) {
            try {
              body = { text: await r.res.text() };
            } catch (error) {
              body = { error };
            }
          } else void r.res.body?.cancel().catch(() => undefined);
          return r;
        });
      } catch (err) {
        if (err instanceof AbmError) throw err;
        const { kind, detail } = this.describeNetworkError(err);
        this.noteFailure(detail);
        throw new AbmError(this.name, kind, `${label} ${detail}`);
      }
      const { res } = result;
      const apple = appleErrorDetail(body.text);
      const why = apple ? ` Apple says: ${this.scrub(apple)}` : '';

      if (res.status === 429 || (res.status === 503 && result.retryAfterMs !== undefined)) {
        const wait = result.retryAfterMs !== undefined ? Math.max(1, Math.ceil(result.retryAfterMs / 1000)) : DEFAULT_RETRY_AFTER_SECONDS;
        const sent = method === 'POST' ? ' The change may or may not have been made: check before trying again.' : '';
        throw new AbmError(this.name, 'rate_limited', `${label} was rate-limited (HTTP ${res.status}). Try again in ${wait} s.${sent}`, res.status, wait);
      }
      if (res.status === 401) {
        this.token = undefined;
        if (attempt === 0) continue;
        throw new AbmError(this.name, 'auth_failed', `${label}: Apple did not accept a new token (HTTP 401).`, 401);
      }
      if (res.status === 403) {
        this.noteSuccess();
        throw new AbmError(this.name, 'forbidden', `${label} was refused (HTTP 403). The API account's role may not allow this.${why}`, 403);
      }
      if (res.status === 404) {
        this.noteSuccess();
        throw new AbmError(this.name, 'not_found', `${label}: not found (HTTP 404).${why}`, 404);
      }
      if (res.status >= 500) {
        const detail = `${label} failed: HTTP ${res.status}.`;
        this.noteFailure(detail);
        throw new AbmError(this.name, 'unreachable', detail, res.status);
      }
      if (res.status === 400 || res.status === 409 || res.status === 422) {
        this.noteSuccess();
        throw new AbmError(this.name, 'rejected', `${label} was rejected (HTTP ${res.status}).${why}`, res.status);
      }
      if (!res.ok) throw new AbmError(this.name, 'bad_response', `${label} failed: HTTP ${res.status}.`, res.status);

      const length = Number(res.headers.get('content-length') ?? '0');
      if (length > MAX_BODY_CHARS) throw new AbmError(this.name, 'bad_response', `${label}: the answer is too large (${length} bytes).`, res.status);
      if (body.error !== undefined || body.text === undefined) {
        const { kind, detail } = this.describeNetworkError(body.error ?? new Error('no body'));
        this.noteFailure(detail);
        throw new AbmError(this.name, kind, `${label} ${detail}`);
      }
      const text = body.text;
      if (text.length > MAX_BODY_CHARS) throw new AbmError(this.name, 'bad_response', `${label}: the answer is too large.`, res.status);
      this.noteSuccess();
      if (text.trim() === '') return {} as T;
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new AbmError(this.name, 'bad_response', `${label}: the answer is not JSON.`, res.status);
      }
    }
  }

  /**
   * Reads an activity's log CSV from the presigned link Apple returns. No credentials are
   * sent; the link itself is never returned or logged.
   */
  async download(link: string, opts: RequestOptions = {}): Promise<string> {
    let url: URL;
    try {
      url = new URL(link);
    } catch {
      throw new AbmError(this.name, 'bad_response', 'the activity log link is not a URL.');
    }
    if (url.protocol !== 'https:' || url.username || url.password) {
      throw new AbmError(this.name, 'bad_response', 'the activity log link is not a plain https link.');
    }
    this.remaining(opts.deadline);
    try {
      return await this.pacer.run(async () => {
        const res = await doFetch(url.toString(), {
          method: 'GET',
          redirect: 'error',
          signal: AbortSignal.timeout(this.remaining(opts.deadline)),
        });
        if (!res.ok) {
          void res.body?.cancel().catch(() => undefined);
          throw new AbmError(this.name, res.status === 403 ? 'forbidden' : 'bad_response', `the activity log download failed: HTTP ${res.status} (the link may have expired).`, res.status);
        }
        const length = Number(res.headers.get('content-length') ?? '0');
        if (length > LIMITS.maxDownloadBytes) {
          void res.body?.cancel().catch(() => undefined);
          throw new AbmError(this.name, 'bad_response', `the activity log is too large (${length} bytes).`);
        }
        const text = await res.text();
        if (text.length > LIMITS.maxDownloadBytes) throw new AbmError(this.name, 'bad_response', 'the activity log is too large.');
        return text;
      });
    } catch (err) {
      if (err instanceof AbmError) throw err;
      const { kind, detail } = this.describeNetworkError(err);
      throw new AbmError(this.name, kind, `activity log download ${detail}`);
    }
  }
}
