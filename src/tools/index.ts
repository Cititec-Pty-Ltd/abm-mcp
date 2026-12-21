import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import { LIMITS, now } from '../org.js';
import { DEVICE_SPECS } from './devices.js';
import { MANAGEMENT_SPECS } from './management.js';
import { buildTool, describeError, runSpec } from './spec.js';
import type { ToolSpec } from './spec.js';
import { compact } from './shared.js';

const LIST_ORGS: ToolSpec = {
  name: 'abm_list_orgs',
  description:
    'The Apple Business Manager organisations (one per customer) this server can use: the name to pass as `org`, its label, ' +
    'whether it is Apple Business Manager or Apple School Manager, and the linked Autotask company ID. Set check to true to ' +
    'also test that each organisation\'s API account can sign in. Run it first to pick the organisation.',
  scope: 'none',
  untrusted: false,
  params: {
    check: { type: 'boolean', description: 'Also get a token from Apple for each organisation, to test its API account (default false).', default: false },
  },
  runGlobal: async (args, reg) => ({
    count: reg.orgs.length,
    timeZone: reg.config.timeZone,
    orgs: await Promise.all(
      reg.orgs.map(async (o) => {
        let signIn: string | undefined;
        if (args.check) {
          try {
            await o.getToken(now() + LIMITS.requestTimeoutMs + 5_000);
            signIn = 'ok';
          } catch (err) {
            signIn = describeError(err, o).message;
          }
        }
        const s = o.state();
        return compact({
          name: o.name,
          label: o.config.label,
          kind: o.config.scope === 'school' ? 'Apple School Manager' : 'Apple Business Manager',
          autotaskCompanyId: o.config.autotaskId,
          signIn,
          held: s.hold ? `${s.hold.kind} (${s.hold.secondsLeft} s left)` : undefined,
        });
      })
    ),
  }),
};

export const ALL_SPECS: ToolSpec[] = [LIST_ORGS, ...DEVICE_SPECS, ...MANAGEMENT_SPECS];

/** For the MCP host's `read_tools`. */
export const READ_TOOL_NAMES: readonly string[] = ALL_SPECS.filter((s) => s.kind !== 'write').map((s) => s.name);
/** For the MCP host's `write_tools`: each call becomes a proposal a human approves. */
export const WRITE_TOOL_NAMES: readonly string[] = ALL_SPECS.filter((s) => s.kind === 'write').map((s) => s.name);

export function listTools(orgNames: readonly string[]): Tool[] {
  return ALL_SPECS.map((s) => buildTool(s, orgNames));
}

const SPEC_BY_NAME = new Map(ALL_SPECS.map((s) => [s.name, s]));

export async function dispatchToolCall(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
  const spec = SPEC_BY_NAME.get(name);
  if (!spec) return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
  return runSpec(spec, args);
}
