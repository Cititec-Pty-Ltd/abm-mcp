import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ConfigError, envPrefixFor, loadConfig, parsePrivateKey } from '../config.js';
import { KEY_A, b64Pem, pemOf, twoOrgEnv } from './test-helpers.js';

describe('configuration', () => {
  it('reads several organisations with their optional keys', () => {
    const c = loadConfig(twoOrgEnv());
    expect(c.timeZone).toBe('Australia/Sydney');
    expect(c.orgs.map((o) => o.name)).toEqual(['alpha', 'bravo-co']);
    expect(c.orgs[0]).toMatchObject({ envPrefix: 'ABM_ALPHA', label: 'Alpha Pty', autotaskId: 101, scope: 'business' });
    expect(c.orgs[0].privateKey.asymmetricKeyType).toBe('ec');
    expect(c.orgs[1].envPrefix).toBe('ABM_BRAVO_CO');
    expect(c.orgs[1].label).toBeUndefined();
  });

  it('starts with no organisations when ABM_ORGS is not set', () => {
    expect(loadConfig({}).orgs).toEqual([]);
  });

  it('maps names to env prefixes', () => {
    expect(envPrefixFor('bravo-co')).toBe('ABM_BRAVO_CO');
  });

  it('refuses bad, reserved and repeated names', () => {
    expect(() => loadConfig({ ABM_ORGS: 'Bad_Name' })).toThrow(/not a valid organisation name/);
    expect(() => loadConfig({ ABM_ORGS: 'all' })).toThrow(/reserved/);
    expect(() => loadConfig({ ...twoOrgEnv(), ABM_ORGS: 'alpha,ALPHA' })).toThrow(/twice/);
  });

  it('names the missing key, never a value', () => {
    const env = twoOrgEnv();
    delete (env as Record<string, string>).ABM_BRAVO_CO_KEY_ID;
    expect(() => loadConfig(env)).toThrow('Organisation "bravo-co" has no ABM_BRAVO_CO_KEY_ID.');
  });

  it('refuses keys of an organisation that is not listed, without echoing the value', () => {
    try {
      loadConfig({ ...twoOrgEnv(), ABM_OLDCO_PRIVATE_KEY: 'leaked-value' });
      expect.unreachable();
    } catch (err) {
      expect((err as Error).message).toMatch(/ABM_OLDCO_PRIVATE_KEY is set but belongs to no organisation/);
      expect((err as Error).message).not.toContain('leaked-value');
    }
  });

  it('checks client IDs, key IDs, scope, Autotask IDs, labels and the time zone', () => {
    expect(() => loadConfig(twoOrgEnv({ ABM_ALPHA_CLIENT_ID: 'abc' }))).toThrow(/does not look like an API account client ID/);
    expect(() => loadConfig(twoOrgEnv({ ABM_ALPHA_SCOPE: 'school' }))).toThrow(/does not start with SCHOOLAPI\./);
    expect(() => loadConfig(twoOrgEnv({ ABM_ALPHA_SCOPE: 'other' }))).toThrow(/business or school/);
    expect(() => loadConfig(twoOrgEnv({ ABM_ALPHA_KEY_ID: 'not a uuid!' }))).toThrow(/KEY_ID/);
    expect(() => loadConfig(twoOrgEnv({ ABM_ALPHA_AUTOTASK_ID: 'abc' }))).toThrow(/AUTOTASK_ID/);
    expect(() => loadConfig(twoOrgEnv({ ABM_ALPHA_LABEL: 'bravo-co' }))).toThrow(/label that matches/);
    expect(() => loadConfig(twoOrgEnv({ ABM_TIME_ZONE: 'Mars/Base' }))).toThrow(ConfigError);
    const school = loadConfig(twoOrgEnv({ ABM_ALPHA_SCOPE: 'School', ABM_ALPHA_CLIENT_ID: 'SCHOOLAPI.33333333-3333-3333-3333-333333333333' }));
    expect(school.orgs[0].scope).toBe('school');
  });
});

describe('private keys', () => {
  it('accepts base64 of the PEM, the PEM itself and the PEM with \\n escapes', () => {
    for (const raw of [b64Pem(KEY_A), pemOf(KEY_A), pemOf(KEY_A).replace(/\n/g, '\\n')]) {
      expect(parsePrivateKey(raw, 'K').asymmetricKeyDetails?.namedCurve).toBe('prime256v1');
    }
  });

  it('refuses other curves, RSA keys and junk, without echoing the value', () => {
    const p384 = generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const rsa = generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    expect(() => parsePrivateKey(p384, 'K')).toThrow(/EC P-256/);
    expect(() => parsePrivateKey(rsa, 'K')).toThrow(/EC P-256/);
    expect(() => parsePrivateKey('not-a-key!', 'K')).toThrow(/neither a PEM key nor base64/);
    expect(() => parsePrivateKey(Buffer.from('hello').toString('base64'), 'K')).toThrow(/does not hold a private key/);
    try {
      parsePrivateKey('-----BEGIN PRIVATE KEY-----\nSECRETSTUFF\n-----END PRIVATE KEY-----', 'K');
    } catch (err) {
      expect((err as Error).message).not.toContain('SECRETSTUFF');
    }
  });
});
