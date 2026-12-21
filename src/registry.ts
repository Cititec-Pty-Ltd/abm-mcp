import { ConfigError, loadConfig } from './config.js';
import type { AbmConfig } from './config.js';
import { AbmOrg } from './org.js';

/** The configured organisations, built once per process (tests can reset). */
export interface Registry {
  config: AbmConfig;
  orgs: AbmOrg[];
  /** By name and by lower-cased label. */
  byKey: Map<string, AbmOrg>;
}

let registry: Registry | undefined;

export function buildRegistry(config: AbmConfig): Registry {
  const orgs = config.orgs.map((c) => new AbmOrg(c));
  const byKey = new Map<string, AbmOrg>();
  for (const o of orgs) {
    byKey.set(o.name, o);
    if (o.config.label) byKey.set(o.config.label.toLowerCase(), o);
  }
  return { config, orgs, byKey };
}

/** Throws ConfigError for a malformed environment. */
export function getRegistry(): Registry {
  registry ??= buildRegistry(loadConfig());
  return registry;
}

export function resetRegistryForTests(next?: Registry): void {
  registry = next;
}

/** The organisation for an `org` argument (name or label, any case), or an error listing the valid names. */
export function resolveOrg(reg: Registry, value: string): AbmOrg {
  const hit = reg.byKey.get(value.trim().toLowerCase());
  if (hit) return hit;
  const names = reg.orgs.map((o) => o.name).join(', ');
  throw new ConfigError(`Unknown organisation "${value.slice(0, 40)}". Configured organisations: ${names || '(none)'}. abm_list_orgs lists them.`);
}
