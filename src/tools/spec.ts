import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import { ConfigError } from '../config.js';
import { AbmError, AbmOrg, LIMITS, now } from '../org.js';
import type { Params } from '../org.js';
import { getRegistry, resolveOrg } from '../registry.js';
import type { Registry } from '../registry.js';
import { logger } from '../utils/logger.js';
import { InputError, errorResult, redactSecrets, textResult, untrustedResult } from './shared.js';

/**
 * Every tool is a row in a table: a name, typed parameters, and a `run` function that
 * calls fixed Apple Business Manager paths. No tool takes a free-form path or filter;
 * every value is validated first. Reads are marked read-only. The two writes (device
 * assignment) are marked as writes so the MCP host turns each call into a proposal that a
 * human approves before it runs. Every tool except abm_list_orgs takes a required `org`;
 * a few reads also accept "all".
 */

export type ParamType = 'string' | 'int' | 'boolean' | 'list' | 'datetime';

export interface ParamSpec {
  type: ParamType;
  description: string;
  required?: boolean;
  enum?: readonly string[];
  min?: number;
  max?: number;
  maxLength?: number;
  /** For list: most items accepted. */
  maxItems?: number;
  /** Rejects text (or each list item) with characters outside this pattern. */
  pattern?: RegExp;
  /** For list: items are upper-cased (serial numbers). */
  upper?: boolean;
  default?: unknown;
}

/** What a tool sees of one organisation for one call. */
export interface Ctx {
  org: AbmOrg;
  timeZone: string;
  /** Absolute end of this call's time budget (ms). */
  deadline: number;
  get<T = unknown>(pathOrUrl: string, params?: Params): Promise<T>;
  cachedGet<T = unknown>(path: string, params?: Params): Promise<T>;
  post<T = unknown>(path: string, body: unknown): Promise<T>;
  download(link: string): Promise<string>;
}

export interface ToolSpec {
  name: string;
  description: string;
  params: Record<string, ParamSpec>;
  /** none: no org argument; one: exactly one organisation; one_or_all: also "all". */
  scope: 'none' | 'one' | 'one_or_all';
  /** read (default) or write. A write runs only after the host's approval. */
  kind?: 'read' | 'write';
  /** A write that can leave a device unmanaged (destructiveHint). */
  destructive?: boolean;
  /** Result carries text from customer admins, resellers or Apple (default true). */
  untrusted?: boolean;
  /** Extra check of the converted arguments, before any network call. */
  check?: (args: Record<string, unknown>, all: boolean) => void;
  run?: (args: Record<string, unknown>, ctx: Ctx) => Promise<unknown>;
  runGlobal?: (args: Record<string, unknown>, reg: Registry) => Promise<unknown>;
}

const ORG_HELP = 'Which Apple Business Manager organisation (customer) to use: a name from abm_list_orgs (its label also works).';

function jsonSchemaFor(p: ParamSpec): Record<string, unknown> {
  const description = p.description;
  const dflt = p.default !== undefined ? { default: p.default } : {};
  switch (p.type) {
    case 'boolean':
      return { type: 'boolean', description, ...dflt };
    case 'int':
      return {
        type: 'integer',
        description,
        ...(p.min !== undefined ? { minimum: p.min } : {}),
        ...(p.max !== undefined ? { maximum: p.max } : {}),
        ...dflt,
      };
    case 'list':
      return {
        type: 'array',
        description,
        items: { type: 'string', ...(p.maxLength !== undefined ? { maxLength: p.maxLength } : {}) },
        minItems: 1,
        ...(p.maxItems !== undefined ? { maxItems: p.maxItems } : {}),
      };
    case 'datetime':
      return { type: 'string', description: `${description} A date (2026-01-31) or UTC date and time (2026-01-31T09:00:00Z).`, maxLength: 30 };
    default:
      return {
        type: 'string',
        description,
        ...(p.enum ? { enum: [...p.enum] } : {}),
        ...(p.maxLength !== undefined ? { maxLength: p.maxLength } : {}),
        ...dflt,
      };
  }
}

export function buildTool(spec: ToolSpec, orgNames: readonly string[]): Tool {
  const properties: Record<string, object> = {};
  const required: string[] = [];
  if (spec.scope !== 'none') {
    const names = spec.scope === 'one_or_all' ? [...orgNames, 'all'] : [...orgNames];
    properties.org = {
      type: 'string',
      description: spec.scope === 'one_or_all' ? `${ORG_HELP} "all" asks every organisation and groups the answers by organisation.` : ORG_HELP,
      ...(orgNames.length ? { enum: names } : {}),
    };
    required.push('org');
  }
  for (const [key, p] of Object.entries(spec.params)) {
    properties[key] = jsonSchemaFor(p);
    if (p.required) required.push(key);
  }
  const write = spec.kind === 'write';
  return {
    name: spec.name,
    description: spec.description,
    inputSchema: { type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false },
    annotations: {
      readOnlyHint: !write,
      destructiveHint: write && spec.destructive === true,
      idempotentHint: !write,
      openWorldHint: true,
    },
  };
}

function checkText(key: string, s: string, p: ParamSpec): void {
  if (p.maxLength !== undefined && s.length > p.maxLength) throw new InputError(`${key} is longer than ${p.maxLength} characters`);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(s)) throw new InputError(`${key} must not contain control characters`);
  if (p.pattern && !p.pattern.test(s)) throw new InputError(`${key} contains characters that are not allowed`);
}

/** "2026-01-31" or an ISO date and time, as Apple's UTC form 2026-01-31T00:00:00Z. */
export function toApiDateTime(key: string, s: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})?)?$/.exec(s);
  if (!m) throw new InputError(`${key} must be a date like 2026-01-31 or a date and time like 2026-01-31T09:00:00Z`);
  const iso = m[4] === undefined ? `${m[1]}-${m[2]}-${m[3]}T00:00:00Z` : s.replace(' ', 'T') + (m[7] ? '' : 'Z');
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) throw new InputError(`${key} is not a valid date`);
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function convert(key: string, p: ParamSpec, value: unknown): unknown {
  switch (p.type) {
    case 'boolean':
      if (typeof value === 'boolean') return value;
      if (value === 'true' || value === 'false') return value === 'true';
      throw new InputError(`${key} must be true or false`);
    case 'int': {
      const n = typeof value === 'string' && /^-?\d+$/.test(value.trim()) ? Number(value) : value;
      if (typeof n !== 'number' || !Number.isSafeInteger(n)) throw new InputError(`${key} must be a whole number`);
      if (p.min !== undefined && n < p.min) throw new InputError(`${key} must be at least ${p.min}`);
      if (p.max !== undefined && n > p.max) throw new InputError(`${key} must be at most ${p.max}`);
      return n;
    }
    case 'list': {
      // An array of text, or one text with items separated by commas, spaces or new lines.
      const items = Array.isArray(value)
        ? value
        : typeof value === 'string'
          ? value.split(/[\s,;]+/)
          : (() => {
              throw new InputError(`${key} must be a list of text values`);
            })();
      const out: string[] = [];
      for (const item of items) {
        if (typeof item !== 'string') throw new InputError(`${key} must be a list of text values`);
        let s = item.trim();
        if (!s) continue;
        if (p.upper) s = s.toUpperCase();
        checkText(key, s, p);
        if (!out.includes(s)) out.push(s);
      }
      if (out.length === 0) throw new InputError(`${key} must not be empty`);
      if (p.maxItems !== undefined && out.length > p.maxItems) throw new InputError(`${key} has ${out.length} items; at most ${p.maxItems} are allowed`);
      return out;
    }
    case 'datetime': {
      if (typeof value !== 'string') throw new InputError(`${key} must be a date`);
      return toApiDateTime(key, value.trim());
    }
    default: {
      if (typeof value !== 'string') throw new InputError(`${key} must be text`);
      const s = value.trim();
      if (s === '') throw new InputError(`${key} must not be empty`);
      if (p.enum) {
        const match = p.enum.find((e) => e.toLowerCase() === s.toLowerCase());
        if (!match) throw new InputError(`${key} must be one of: ${p.enum.join(', ')}`);
        return match;
      }
      checkText(key, s, p);
      return s;
    }
  }
}

/** Validates the arguments (not `org`); returns them converted, with defaults filled in. */
export function validateArgs(spec: ToolSpec, args: Record<string, unknown>): Record<string, unknown> {
  for (const key of Object.keys(args)) {
    if (key === 'org' && spec.scope !== 'none') continue;
    if (!(key in spec.params)) throw new InputError(`Unknown parameter: ${key}`);
  }
  const out: Record<string, unknown> = {};
  for (const [key, p] of Object.entries(spec.params)) {
    const given = args[key];
    const raw = given === undefined || given === null ? p.default : given;
    if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '') || (Array.isArray(raw) && raw.length === 0)) {
      if (p.required) throw new InputError(`${key} is required`);
      continue;
    }
    out[key] = convert(key, p, raw);
  }
  return out;
}

export function makeCtx(org: AbmOrg, timeZone: string, deadline = now() + LIMITS.callBudgetMs): Ctx {
  return {
    org,
    timeZone,
    deadline,
    get: (pathOrUrl, params = []) => org.get(pathOrUrl, params, { deadline }),
    cachedGet: (path, params = []) => org.cachedGet(path, params, { deadline }),
    post: (path, body) => org.post(path, body, { deadline }),
    download: (link) => org.download(link, { deadline }),
  };
}

/** Structured error for one organisation; secrets scrubbed. */
export function describeError(err: unknown, org?: AbmOrg): { message: string; structured: Record<string, unknown> } {
  if (err instanceof AbmError) {
    return {
      message: org ? org.scrub(err.message) : err.message,
      structured: {
        error: err.kind,
        org: err.org,
        ...(err.httpStatus !== undefined ? { httpStatus: err.httpStatus } : {}),
        ...(err.retryAfterSeconds !== undefined ? { retryAfterSeconds: err.retryAfterSeconds } : {}),
      },
    };
  }
  if (err instanceof InputError || err instanceof ConfigError) return { message: err.message, structured: { error: 'invalid_input' } };
  const raw = (err as Error)?.message ?? String(err);
  const name = org?.name;
  const message = `${name ? `[${name}] ` : ''}error: ${org ? org.scrub(raw) : raw}`.slice(0, 600);
  logger.error('Tool failed', { org: name, error: message });
  return { message, structured: { error: 'internal', ...(name ? { org: name } : {}) } };
}

export async function runSpec(spec: ToolSpec, args: Record<string, unknown>): Promise<CallToolResult> {
  let reg: Registry;
  try {
    reg = getRegistry();
  } catch (err) {
    if (err instanceof ConfigError) return errorResult(`The server configuration is not valid: ${err.message}`);
    throw err;
  }

  const rawOrg = args.org;
  const all = spec.scope === 'one_or_all' && typeof rawOrg === 'string' && rawOrg.trim().toLowerCase() === 'all';
  let valid: Record<string, unknown>;
  try {
    valid = validateArgs(spec, args);
    spec.check?.(valid, all);
  } catch (err) {
    return errorResult(describeError(err).message, { error: 'invalid_input' });
  }

  if (spec.scope === 'none') {
    const out = redactSecrets(await spec.runGlobal!(valid, reg));
    return spec.untrusted === false ? textResult(out) : untrustedResult(out, 'all');
  }

  if (reg.orgs.length === 0) {
    return errorResult(
      "No Apple Business Manager organisations are configured. Set ABM_ORGS and each organisation's _CLIENT_ID, _KEY_ID and _PRIVATE_KEY.",
      { error: 'not_configured' }
    );
  }
  if (typeof rawOrg !== 'string' || rawOrg.trim() === '') {
    const names = reg.orgs.map((o) => o.name).join(', ');
    return errorResult(`org is required: one of ${names}${spec.scope === 'one_or_all' ? ', or "all"' : ''}.`, { error: 'invalid_input' });
  }

  if (rawOrg.trim().toLowerCase() === 'all') {
    if (spec.scope !== 'one_or_all') {
      return errorResult(`${spec.name} needs one organisation, not "all". Configured organisations: ${reg.orgs.map((o) => o.name).join(', ')}.`, {
        error: 'invalid_input',
      });
    }
    const settled = await Promise.all(
      reg.orgs.map(async (org) => {
        try {
          const data = await spec.run!(valid, makeCtx(org, reg.config.timeZone));
          return { ok: true as const, org: org.name, data };
        } catch (err) {
          const { message, structured } = describeError(err, org);
          return { ok: false as const, org: org.name, error: structured.error, message };
        }
      })
    );
    const out = {
      orgs: reg.orgs.length,
      results: settled.filter((s) => s.ok).map((s) => ({ org: s.org, ...(s.ok ? (s.data as object) : {}) })),
      failed: settled.filter((s) => !s.ok).map((s) => (s.ok ? {} : { org: s.org, error: s.error, message: s.message })),
    };
    const safe = redactSecrets(out);
    return spec.untrusted === false ? textResult(safe) : untrustedResult(safe, 'all');
  }

  let org: AbmOrg;
  try {
    org = resolveOrg(reg, rawOrg);
  } catch (err) {
    return errorResult(describeError(err).message, { error: 'invalid_input' });
  }
  try {
    const out = redactSecrets({ org: org.name, ...((await spec.run!(valid, makeCtx(org, reg.config.timeZone))) as object) });
    return spec.untrusted === false ? textResult(out) : untrustedResult(out, org.name);
  } catch (err) {
    const { message, structured } = describeError(err, org);
    if (spec.kind === 'write') logger.warn('Write failed', { tool: spec.name, org: org.name, error: structured.error });
    return errorResult(message, structured);
  }
}
