import { AbmError } from '../org.js';
import { ID_RE, SERIALS } from './devices.js';
import { collect, resource } from './jsonapi.js';
import { InputError, arr, clean, compact, fmtDate, num, obj } from './shared.js';
import type { Ctx, ToolSpec } from './spec.js';
import { withFieldFallback } from './fields.js';

/** MDM servers, device assignment (the only writes), activities and audit events. */

const SERVER_FIELDS = 'serverName,serverType,status,deviceCount,defaultProductFamilies,lastConnectedDateTime,lastConnectedIp,createdDateTime,updatedDateTime';
/** The MDM server fields every organisation has. Apple serves the newer ones (status, deviceCount, defaultProductFamilies,
 * lastConnected...) only to some organisations so far, and rejects the whole request otherwise. */
export const BASIC_SERVER_FIELDS = 'serverName,serverType,createdDateTime,updatedDateTime';
export const NEWER_FIELDS_NOTE = 'Apple does not serve status, device counts, default product families or last connection for this organisation yet.';


const MDM_SERVER_ID = { type: 'string' as const, description: 'The MDM server ID (from abm_list_mdm_servers).', required: true, maxLength: 80, pattern: ID_RE };

const LIST_SERVERS: ToolSpec = {
  name: 'abm_list_mdm_servers',
  description:
    'The MDM servers (device management services) in an organisation: ID, name, type (MDM, APPLE_CONFIGURATOR, APPLE_MDM), status, ' +
    'how many devices are assigned, the product families assigned by default, and when and from which IP it last connected to Apple.',
  scope: 'one_or_all',
  params: {},
  run: async (_args, ctx) => {
    const { result: page, basic } = await withFieldFallback(SERVER_FIELDS, BASIC_SERVER_FIELDS, (fields) =>
      collect(ctx, '/v1/mdmServers', [['fields[mdmServers]', fields]], 1000, 5)
    );
    const servers = page.items.map((s) => {
      const a = s.attributes;
      return compact({
        id: s.id,
        name: clean(a.serverName, 100),
        type: clean(a.serverType, 30),
        status: clean(a.status, 30),
        devices: num(a.deviceCount),
        defaultProductFamilies: arr(a.defaultProductFamilies).map((x) => clean(x, 30)).filter(Boolean),
        lastConnected: fmtDate(a.lastConnectedDateTime, ctx.timeZone),
        lastConnectedIp: clean(a.lastConnectedIp, 45),
        created: fmtDate(a.createdDateTime, ctx.timeZone),
        updated: fmtDate(a.updatedDateTime, ctx.timeZone),
      });
    });
    return compact({ count: servers.length, mdmServers: servers, note: basic ? NEWER_FIELDS_NOTE : undefined });
  },
};

const SERVER_DEVICES: ToolSpec = {
  name: 'abm_list_mdm_server_devices',
  description: 'The serial numbers of the devices assigned to one MDM server (up to 5,000). abm_search_devices gives details for a serial.',
  scope: 'one',
  params: {
    mdm_server_id: MDM_SERVER_ID,
    limit: { type: 'int', description: 'Most serial numbers returned (default 1000).', min: 1, max: 5000, default: 1000 },
  },
  run: async (args, ctx) => {
    const id = args.mdm_server_id as string;
    const page = await collect(ctx, `/v1/mdmServers/${encodeURIComponent(id)}/relationships/devices`, [], args.limit as number, 10);
    return compact({ mdmServerId: id, count: page.items.length, more: page.more || undefined, serials: page.items.map((r) => r.id) });
  },
};

/** The server a write targets: checked to exist first, so the result can name it. */
async function targetServer(ctx: Ctx, id: string): Promise<{ id: string; name?: string; type?: string }> {
  try {
    const s = resource(obj(await ctx.get(`/v1/mdmServers/${encodeURIComponent(id)}`, [['fields[mdmServers]', 'serverName,serverType']])).data);
    return compact({ id: s.id || id, name: clean(s.attributes.serverName, 100), type: clean(s.attributes.serverType, 30) }) as { id: string };
  } catch (err) {
    if (err instanceof AbmError && err.kind === 'not_found') {
      throw new AbmError(err.org, 'not_found', `there is no MDM server with ID ${id} in this organisation: nothing was changed. abm_list_mdm_servers lists them.`, 404);
    }
    throw err;
  }
}

function activityOut(doc: unknown, timeZone: string): Record<string, unknown> {
  const r = resource(obj(doc).data);
  const a = r.attributes;
  return compact({
    activityId: r.id,
    status: clean(a.status, 30),
    subStatus: clean(a.subStatus, 40),
    created: fmtDate(a.createdDateTime, timeZone),
    completed: fmtDate(a.completedDateTime, timeZone),
  });
}

function assignmentWrite(kind: 'ASSIGN_DEVICES' | 'UNASSIGN_DEVICES'): ToolSpec {
  const assign = kind === 'ASSIGN_DEVICES';
  return {
    name: assign ? 'abm_assign_devices' : 'abm_unassign_devices',
    kind: 'write',
    destructive: !assign,
    description: assign
      ? 'WRITE (needs approval): assign devices to an MDM server, so they enrol with it at their next setup (Automated Device Enrollment). ' +
        'A device already assigned to another server moves to this one. Up to 100 serials. Before proposing, show the user each device\'s ' +
        'current MDM server and the target server. Apple processes the change in the background: check it with abm_get_activity.'
      : 'WRITE (needs approval): unassign devices from an MDM server. They then enrol with no MDM server at their next setup, until ' +
        'assigned again. Up to 100 serials. Before proposing, show the user the devices and their current MDM server. Apple processes the ' +
        'change in the background: check it with abm_get_activity.',
    scope: 'one',
    params: {
      serials: SERIALS(100, true),
      mdm_server_id: {
        ...MDM_SERVER_ID,
        description: assign ? 'The MDM server to assign the devices to (from abm_list_mdm_servers).' : 'The MDM server the devices are assigned to now (from abm_list_mdm_servers).',
      },
    },
    run: async (args, ctx) => {
      const serials = args.serials as string[];
      const server = await targetServer(ctx, args.mdm_server_id as string);
      const doc = await ctx.post('/v1/orgDeviceActivities', {
        data: {
          type: 'orgDeviceActivities',
          attributes: { activityType: kind },
          relationships: {
            mdmServer: { data: { type: 'mdmServers', id: server.id } },
            devices: { data: serials.map((id) => ({ type: 'orgDevices', id })) },
          },
        },
      });
      return {
        submitted: kind,
        mdmServer: server,
        devices: serials.length,
        serials,
        activity: activityOut(doc, ctx.timeZone),
        next: 'Apple processes this in the background. Check it with abm_get_activity and the activityId: it lists the result for each serial when done.',
      };
    },
  };
}

/** A small CSV parser (quoted fields, doubled quotes, CRLF). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      if (row.some((f) => f !== '')) rows.push(row);
      row = [];
      field = '';
    } else field += c;
  }
  row.push(field);
  if (row.some((f) => f !== '')) rows.push(row);
  return rows;
}

const MAX_LOG_ROWS = 300;

const GET_ACTIVITY: ToolSpec = {
  name: 'abm_get_activity',
  description:
    'The status of a device assignment activity (from abm_assign_devices or abm_unassign_devices, kept by Apple for 30 days): ' +
    'IN_PROGRESS, COMPLETED, STOPPED or FAILED, with a sub-status. When it is complete, the result for each serial from Apple\'s activity log.',
  scope: 'one',
  params: {
    activity_id: { type: 'string', description: 'The activityId the assignment returned.', required: true, maxLength: 80, pattern: ID_RE },
    include_log: { type: 'boolean', description: 'Read the per-device log when the activity is complete (default true).', default: true },
  },
  run: async (args, ctx) => {
    const doc = await ctx.get(`/v1/orgDeviceActivities/${encodeURIComponent(args.activity_id as string)}`);
    const out = activityOut(doc, ctx.timeZone);
    const link = resource(obj(doc).data).attributes.downloadUrl;
    if (args.include_log && typeof link === 'string' && link) {
      try {
        const rows = parseCsv(await ctx.download(link));
        const [header, ...body] = rows;
        const keys = (header ?? []).map((h, i) => clean(h, 40) ?? `column${i + 1}`);
        out.log = compact({
          rows: body.length,
          results: body.slice(0, MAX_LOG_ROWS).map((r) => Object.fromEntries(keys.map((k, i) => [k, clean(r[i], 300) ?? '']))),
          cut: body.length > MAX_LOG_ROWS ? `first ${MAX_LOG_ROWS} rows shown` : undefined,
        });
      } catch (err) {
        if (!(err instanceof AbmError)) throw err;
        out.log = { unavailable: ctx.org.scrub(err.message) };
      }
    }
    return out;
  },
};

const AUDIT_TYPES = [
  'DEVICE_ADDED_TO_ORG',
  'DEVICE_REMOVED_FROM_ORG',
  'DEVICE_ASSIGNED_TO_SERVER',
  'DEVICE_UNASSIGNED_FROM_SERVER',
  'DEVICE_IS_ERASED',
  'SUBJECT_HAS_APPLECARE_PURCHASE_ADDED',
  'SUBJECT_HAS_APPLECARE_PURCHASE_REMOVED',
  'API_ACCOUNT_CREATED_WITH_KEY',
  'API_ACCOUNT_CREATED_WITHOUT_KEY',
  'API_ACCOUNT_DELETED',
  'API_ACCOUNT_KEY_GENERATED',
  'API_ACCOUNT_KEY_REVOKED',
  'API_ACCOUNT_ROLE_LOCATION_CHANGED',
  'ACCOUNT_ADDED',
  'ACCOUNT_DELETED',
  'ACCOUNT_ROLE_LOCATION_CHANGED',
  'ROLE_CREATED',
  'ROLE_UPDATED',
  'TERMS_ACCEPTED',
] as const;

const AUDIT_DATA_FIELDS = [
  'eventDataDeviceAddedToOrg',
  'eventDataDeviceRemovedFromOrg',
  'eventDataDeviceAssignedToServer',
  'eventDataDeviceUnassignedFromServer',
  'eventDataDeviceIsErased',
];

/** Event details: plain values only, one level deep, cut short. */
function eventData(a: Record<string, unknown>): Record<string, unknown> | undefined {
  for (const f of AUDIT_DATA_FIELDS) {
    const d = obj(a[f]);
    if (Object.keys(d).length === 0) continue;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(d).slice(0, 20)) {
      if (typeof v === 'string' || typeof v === 'number') out[k] = clean(v, 200);
      else if (typeof v === 'boolean') out[k] = v;
      else if (Array.isArray(v)) out[k] = v.slice(0, 20).map((x) => (typeof x === 'string' || typeof x === 'number' ? clean(x, 100) : '[object]'));
    }
    return out;
  }
  return undefined;
}

const AUDIT: ToolSpec = {
  name: 'abm_list_audit_events',
  description:
    'Audit events in an organisation between two times: devices added, removed, assigned or unassigned to an MDM server, erased, ' +
    'AppleCare added or removed, and account, API account and role changes. Shows who did it (person or API account), to what, and the outcome. ' +
    'Pages: pass next_cursor back as cursor with the same filters.',
  scope: 'one',
  params: {
    start: { type: 'datetime', description: 'Start of the time range.', required: true },
    end: { type: 'datetime', description: 'End of the time range.', required: true },
    type: { type: 'string', description: 'Only this event type.', enum: AUDIT_TYPES },
    limit: { type: 'int', description: 'Most events returned (default 100).', min: 1, max: 1000, default: 100 },
    cursor: { type: 'string', description: 'next_cursor from the previous call, with the same filters.', maxLength: 500, pattern: /^[A-Za-z0-9+/=_.:-]+$/ },
  },
  check: (args) => {
    if ((args.start as string) >= (args.end as string)) throw new InputError('start must be earlier than end');
  },
  run: async (args, ctx) => {
    const params: [string, string | number][] = [
      ['filter[startTimestamp]', args.start as string],
      ['filter[endTimestamp]', args.end as string],
      ['fields[auditEvents]', ['eventDateTime', 'type', 'category', 'actorType', 'actorName', 'subjectType', 'subjectId', 'subjectName', 'outcome', ...AUDIT_DATA_FIELDS].join(',')],
    ];
    if (args.type) params.push(['filter[type]', args.type as string]);
    if (args.cursor) params.push(['cursor', args.cursor as string]);
    const limit = args.limit as number;
    const page = await collect(ctx, '/v1/auditEvents', params, limit, 1, limit);
    const events = page.items.map((r) => {
      const a = r.attributes;
      return compact({
        time: fmtDate(a.eventDateTime, ctx.timeZone),
        type: clean(a.type, 60),
        category: clean(a.category, 40),
        actor: compact({ type: clean(a.actorType, 30), name: clean(a.actorName, 100) }),
        subject: compact({ type: clean(a.subjectType, 30), id: clean(a.subjectId, 80), name: clean(a.subjectName, 100) }),
        outcome: clean(a.outcome, 30),
        details: eventData(a),
      });
    });
    return compact({ count: events.length, events, next_cursor: page.nextCursor, more: page.more || undefined });
  },
};

export const ASSIGN = assignmentWrite('ASSIGN_DEVICES');
export const UNASSIGN = assignmentWrite('UNASSIGN_DEVICES');

export const MANAGEMENT_SPECS: ToolSpec[] = [LIST_SERVERS, SERVER_DEVICES, GET_ACTIVITY, AUDIT, ASSIGN, UNASSIGN];
