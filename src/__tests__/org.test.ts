import { createPublicKey, verify } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ASSERTION_AUDIENCE, LIMITS, setClockForTests, setFetchForTests } from '../org.js';
import { getRegistry, resetRegistryForTests } from '../registry.js';
import { CLIENT_A, KEY_A, KID_A, fakeApple, json, list, textOf, useRegistry } from './test-helpers.js';
import { dispatchToolCall } from '../tools/index.js';

const saved = { ...LIMITS };
beforeEach(() => {
  LIMITS.minGapMs = 0;
  useRegistry();
});
afterEach(() => {
  Object.assign(LIMITS, saved);
  setFetchForTests(undefined);
  setClockForTests(undefined);
  resetRegistryForTests(undefined);
});

const alpha = () => getRegistry().byKey.get('alpha')!;
const SERVERS = 'GET /v1/mdmServers';

describe('sign-in', () => {
  it('sends a signed ES256 client assertion and the business scope to Apple', async () => {
    const f = fakeApple({ [SERVERS]: list([]) });
    await alpha().get('/v1/mdmServers');
    const [t] = f.tokenCalls('alpha');
    expect(t.url.toString()).toBe('https://account.apple.com/auth/oauth2/token');
    expect(t.method).toBe('POST');
    const body = new URLSearchParams(String(t.init.body));
    expect(body.get('grant_type')).toBe('client_credentials');
    expect(body.get('client_id')).toBe(CLIENT_A);
    expect(body.get('client_assertion_type')).toBe('urn:ietf:params:oauth:client-assertion-type:jwt-bearer');
    expect(body.get('scope')).toBe('business.api');

    const [h, p, s] = body.get('client_assertion')!.split('.');
    const header = JSON.parse(Buffer.from(h, 'base64url').toString());
    const payload = JSON.parse(Buffer.from(p, 'base64url').toString());
    expect(header).toEqual({ alg: 'ES256', kid: KID_A, typ: 'JWT' });
    expect(payload).toMatchObject({ sub: CLIENT_A, iss: CLIENT_A, aud: ASSERTION_AUDIENCE });
    expect(payload.exp - payload.iat).toBe(600);
    expect(payload.jti).toMatch(/^[0-9a-f-]{36}$/);
    const ok = verify('sha256', Buffer.from(`${h}.${p}`), { key: createPublicKey(KEY_A.privateKey), dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url'));
    expect(ok).toBe(true);

    const [call] = f.apiCalls('alpha');
    expect((call.init.headers as Record<string, string>).Authorization).toBe('Bearer tok-alpha-1');
    expect(call.url.host).toBe('api-business.apple.com');
  });

  it('caches the token per organisation and asks for one at a time', async () => {
    const f = fakeApple({ [SERVERS]: list([]) });
    await Promise.all([alpha().get('/v1/mdmServers'), alpha().get('/v1/mdmServers'), alpha().get('/v1/mdmServers')]);
    await alpha().get('/v1/mdmServers');
    expect(f.tokenCalls('alpha')).toHaveLength(1);
  });

  it('refreshes a token 60 s before it expires', async () => {
    let t = 1_000_000;
    setClockForTests(() => t);
    const f = fakeApple({ [SERVERS]: list([]) });
    await alpha().get('/v1/mdmServers');
    t += 3540_000 - 1000;
    await alpha().get('/v1/mdmServers');
    expect(f.tokenCalls()).toHaveLength(1);
    t += 2000;
    await alpha().get('/v1/mdmServers');
    expect(f.tokenCalls()).toHaveLength(2);
  });

  it('holds a refused account for 10 minutes without retrying, while the other organisation works', async () => {
    const f = fakeApple({ 'alpha token': json({ error: 'invalid_client' }, 400), [SERVERS]: list([]) });
    await expect(alpha().get('/v1/mdmServers')).rejects.toThrow(/\[alpha\] auth_failed: Apple refused the API account \(HTTP 400 \(invalid_client\)\)/);
    await expect(alpha().get('/v1/mdmServers')).rejects.toThrow(/Not tried again for 600 s/);
    expect(f.tokenCalls('alpha')).toHaveLength(1);
    await getRegistry().byKey.get('bravo-co')!.get('/v1/mdmServers');
  });

  it('gets a new token once after a 401', async () => {
    let n = 0;
    const f = fakeApple({ [SERVERS]: () => (++n === 1 ? json({}, 401) : list([])) });
    await alpha().get('/v1/mdmServers');
    expect(f.tokenCalls()).toHaveLength(2);
  });
});

describe('requests', () => {
  it('retries a GET once after a short 429 and reports a long one as rate_limited', async () => {
    let n = 0;
    fakeApple({ [SERVERS]: () => (++n === 1 ? json({}, 429, { 'Retry-After': '0' }) : list([])) });
    await alpha().get('/v1/mdmServers');
    expect(n).toBe(2);
    fakeApple({ [SERVERS]: json({}, 429, { 'Retry-After': '120' }) });
    await expect(alpha().get('/v1/mdmServers')).rejects.toMatchObject({ kind: 'rate_limited', retryAfterSeconds: 120 });
  });

  it('never retries a POST after a 429, and says the change may have been made', async () => {
    let n = 0;
    fakeApple({ 'POST /v1/orgDeviceActivities': () => (++n, json({}, 429, { 'Retry-After': '0' })) });
    await expect(alpha().post('/v1/orgDeviceActivities', {})).rejects.toThrow(/may or may not have been made/);
    expect(n).toBe(1);
  });

  it("shows Apple's error detail on a rejected request", async () => {
    fakeApple({ 'POST /v1/orgDeviceActivities': json({ errors: [{ code: 'ENTITY_ERROR', detail: 'Invalid serial number' }] }, 409) });
    await expect(alpha().post('/v1/orgDeviceActivities', {})).rejects.toThrow(/rejected \(HTTP 409\)\. Apple says: ENTITY_ERROR: Invalid serial number/);
  });

  it('follows next links only on the same API host', () => {
    expect(alpha().apiUrl('https://api-business.apple.com/v1/orgDevices?cursor=x').toString()).toContain('cursor=x');
    expect(() => alpha().apiUrl('https://evil.example.invalid/v1/orgDevices')).toThrow(/outside the Apple API/);
    expect(() => alpha().apiUrl('https://api-business.apple.com/other')).toThrow(/outside the Apple API/);
    expect(() => alpha().apiUrl('/v1/../x')).toThrow();
  });

  it('marks an organisation unreachable after 5 failures in a row', async () => {
    fakeApple({ [SERVERS]: json({}, 502) });
    for (let i = 0; i < 5; i++) await expect(alpha().get('/v1/mdmServers')).rejects.toThrow(/unreachable/);
    await expect(alpha().get('/v1/mdmServers')).rejects.toThrow(/5 failures in a row/);
  });

  it('never returns a token or a presigned link signature in an error', async () => {
    fakeApple({
      [SERVERS]: () => {
        throw Object.assign(new Error('boom Bearer tok-alpha-1 https://x.example.invalid/f.csv?X-Amz-Signature=abcdef123'), {});
      },
    });
    const r = await dispatchToolCall('abm_list_mdm_servers', { org: 'alpha' });
    expect(textOf(r)).not.toContain('tok-alpha-1');
    expect(textOf(r)).not.toContain('abcdef123');
  });
});
