import { createPrivateKey } from 'node:crypto';
import type { KeyObject } from 'node:crypto';

/**
 * Organisation configuration, read once from the environment (the service's env file on
 * the MCP host). One process serves several Apple Business Manager organisations, one per
 * customer, each with its own API account:
 *
 *   ABM_ORGS=cititec,acme
 *   ABM_ACME_CLIENT_ID=BUSINESSAPI.<uuid>
 *   ABM_ACME_KEY_ID=<uuid>
 *   ABM_ACME_PRIVATE_KEY=<the .pem, base64-encoded on one line>
 *   ABM_ACME_LABEL=Acme              (optional)
 *   ABM_ACME_AUTOTASK_ID=123         (optional)
 *   ABM_ACME_SCOPE=business          (optional: business, the default, or school)
 *   ABM_TIME_ZONE=Australia/Sydney   (optional, default UTC)
 *
 * Every check here is offline: a broken or unreachable organisation never stops the server
 * from starting. A malformed file does, with a message that names the key (never a value).
 */

export class ConfigError extends Error {}

export type OrgScope = 'business' | 'school';

export interface OrgConfig {
  /** Lower-case name used in the `org` argument. */
  name: string;
  /** Prefix of this organisation's env keys, e.g. ABM_ACME. */
  envPrefix: string;
  label?: string;
  clientId: string;
  keyId: string;
  /** The API account's EC P-256 private key. Never logged or returned. */
  privateKey: KeyObject;
  scope: OrgScope;
  autotaskId?: number;
}

export interface AbmConfig {
  orgs: OrgConfig[];
  timeZone: string;
}

export const ORG_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,18}[a-z0-9])?$/;
const SUFFIXES = ['CLIENT_ID', 'KEY_ID', 'PRIVATE_KEY', 'LABEL', 'AUTOTASK_ID', 'SCOPE'] as const;
/** Names that would clash with tool keywords. */
const RESERVED = new Set(['all', 'any', 'none', 'default']);

export function envPrefixFor(name: string): string {
  return `ABM_${name.toUpperCase().replace(/-/g, '_')}`;
}

/** API host and OAuth scope for each kind of organisation. */
export const SCOPES: Record<OrgScope, { apiBase: string; oauthScope: string; clientPrefix: string }> = {
  business: { apiBase: 'https://api-business.apple.com', oauthScope: 'business.api', clientPrefix: 'BUSINESSAPI.' },
  school: { apiBase: 'https://api-school.apple.com', oauthScope: 'school.api', clientPrefix: 'SCHOOLAPI.' },
};

/**
 * The private key from its env value: the .pem file base64-encoded on one line (what the
 * host's deploy script writes), or the PEM itself with its line breaks written as \n.
 * Only an EC P-256 key is accepted (Apple signs client assertions with ES256).
 */
export function parsePrivateKey(raw: string, key: string): KeyObject {
  let pem = raw.trim();
  if (!pem.includes('-----BEGIN')) {
    if (!/^[A-Za-z0-9+/=\s]+$/.test(pem)) throw new ConfigError(`${key} is neither a PEM key nor base64 of one.`);
    pem = Buffer.from(pem.replace(/\s+/g, ''), 'base64').toString('utf8');
  }
  pem = pem.replace(/\\n/g, '\n');
  if (!/-----BEGIN (EC |)PRIVATE KEY-----/.test(pem)) {
    throw new ConfigError(`${key} does not hold a private key (expected the .pem file Apple Business Manager gave for the API account).`);
  }
  let keyObject: KeyObject;
  try {
    keyObject = createPrivateKey({ key: pem, format: 'pem' });
  } catch {
    throw new ConfigError(`${key} could not be read as a private key.`);
  }
  if (keyObject.asymmetricKeyType !== 'ec' || keyObject.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new ConfigError(`${key} must be an EC P-256 key (Apple's API account keys are).`);
  }
  return keyObject;
}

export function parseTimeZone(raw: string | undefined): string {
  const tz = raw?.trim() || 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    throw new ConfigError('ABM_TIME_ZONE is not an IANA time zone (example: Australia/Sydney).');
  }
  return tz;
}

type Env = Record<string, string | undefined>;

/**
 * Reads and checks the configuration. Returns an empty list when ABM_ORGS is not set
 * (tools then say the server is not configured).
 */
export function loadConfig(env: Env = process.env): AbmConfig {
  const timeZone = parseTimeZone(env.ABM_TIME_ZONE);
  const listed = (env.ABM_ORGS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const seen = new Set<string>();
  const orgs: OrgConfig[] = [];
  for (const raw of listed) {
    const name = raw.toLowerCase();
    if (!ORG_NAME_RE.test(name)) {
      throw new ConfigError(
        `ABM_ORGS: "${raw.slice(0, 30)}" is not a valid organisation name (lower-case letters, digits and "-", 1-20 characters, starting and ending with a letter or digit).`
      );
    }
    if (RESERVED.has(name)) throw new ConfigError(`ABM_ORGS: "${name}" is a reserved word; pick another name.`);
    if (seen.has(name)) throw new ConfigError(`ABM_ORGS lists "${name}" twice.`);
    seen.add(name);

    const prefix = envPrefixFor(name);
    const get = (suffix: string) => env[`${prefix}_${suffix}`]?.trim() ?? '';
    for (const suffix of ['CLIENT_ID', 'KEY_ID', 'PRIVATE_KEY']) {
      if (!get(suffix)) throw new ConfigError(`Organisation "${name}" has no ${prefix}_${suffix}.`);
    }

    const scopeRaw = (get('SCOPE') || 'business').toLowerCase();
    if (scopeRaw !== 'business' && scopeRaw !== 'school') throw new ConfigError(`${prefix}_SCOPE must be business or school.`);
    const scope = scopeRaw as OrgScope;

    const clientId = get('CLIENT_ID');
    if (!/^[A-Z]+API\.[0-9a-fA-F-]{8,64}$/.test(clientId)) {
      throw new ConfigError(`${prefix}_CLIENT_ID does not look like an API account client ID (example: BUSINESSAPI.<uuid>).`);
    }
    if (!clientId.startsWith(SCOPES[scope].clientPrefix)) {
      throw new ConfigError(`${prefix}_CLIENT_ID does not start with ${SCOPES[scope].clientPrefix}: check ${prefix}_SCOPE.`);
    }
    const keyId = get('KEY_ID');
    if (!/^[0-9a-fA-F-]{8,64}$/.test(keyId)) throw new ConfigError(`${prefix}_KEY_ID does not look like a key ID (a UUID).`);
    const privateKey = parsePrivateKey(get('PRIVATE_KEY'), `${prefix}_PRIVATE_KEY`);

    let autotaskId: number | undefined;
    const at = get('AUTOTASK_ID');
    if (at) {
      if (!/^\d{1,12}$/.test(at)) throw new ConfigError(`${prefix}_AUTOTASK_ID must be a number.`);
      autotaskId = Number(at);
    }

    const label = get('LABEL').slice(0, 60) || undefined;
    orgs.push({ name, envPrefix: prefix, label, clientId, keyId, privateKey, scope, autotaskId });
  }

  // A key for an organisation that is not listed is almost always a typo or a half-removed
  // customer: refuse it rather than silently ignore credentials.
  const known = new Set(orgs.flatMap((o) => SUFFIXES.map((s) => `${o.envPrefix}_${s}`)));
  const keyRe = new RegExp(`^ABM_[A-Z0-9_]+_(${SUFFIXES.join('|')})$`);
  for (const key of Object.keys(env)) {
    if (env[key] === undefined || !keyRe.test(key) || known.has(key)) continue;
    throw new ConfigError(`${key} is set but belongs to no organisation in ABM_ORGS. Add the organisation to ABM_ORGS or remove the key.`);
  }

  // Labels must not shadow another organisation's name or label (both are accepted as `org`).
  const keys = new Map<string, string>();
  for (const o of orgs) {
    for (const k of [o.name, o.label?.toLowerCase()].filter(Boolean) as string[]) {
      const other = keys.get(k);
      if (other && other !== o.name) throw new ConfigError(`Organisation "${o.name}" has a label that matches organisation "${other}".`);
      keys.set(k, o.name);
    }
  }

  return { orgs, timeZone };
}
