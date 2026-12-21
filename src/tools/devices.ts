import type { Params } from '../org.js';
import { AbmError } from '../org.js';
import { collect, resource, resources } from './jsonapi.js';
import type { Resource } from './jsonapi.js';
import { InputError, arr, bool, clean, compact, fmtDate, num, obj } from './shared.js';
import type { Ctx, ParamSpec, ToolSpec } from './spec.js';
import { withFieldFallback } from './fields.js';

/** Apple serial numbers: letters and digits (10-12 today; older and odd ones vary). */
export const SERIAL_RE = /^[A-Z0-9]{8,20}$/;
/** MDM server and activity IDs are opaque: kept to a safe alphabet. */
export const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

export const SERIALS = (max: number, required = false): ParamSpec => ({
  type: 'list',
  description: `Device serial numbers (at most ${max}), as a list or separated by commas.`,
  maxItems: max,
  maxLength: 20,
  pattern: SERIAL_RE,
  upper: true,
  required,
});

const PRODUCT_FAMILIES = ['Mac', 'iPhone', 'iPad', 'iPod', 'AppleTV', 'Watch', 'Vision'] as const;
const PURCHASE_SOURCES = ['APPLE', 'RESELLER', 'MANUALLY_ADDED'] as const;

/** Fields asked for in lists (no IMEI, MEID or MAC addresses: those are on abm_get_device). */
const LIST_FIELDS = [
  'serialNumber',
  'deviceModel',
  'productFamily',
  'productType',
  'deviceCapacity',
  'color',
  'partNumber',
  'orderNumber',
  'orderDateTime',
  'purchaseSourceType',
  'purchaseSourceId',
  'status',
  'addedToOrgDateTime',
  'updatedDateTime',
].join(',');

/** One device as tools show it. `full` adds identifiers and migration details. */
export function deviceOut(r: Resource, timeZone: string, full = false): Record<string, unknown> {
  const a = r.attributes;
  const list = (v: unknown) => arr(v).map((x) => clean(x, 40)).filter(Boolean);
  return compact({
    serial: clean(a.serialNumber, 30) ?? clean(r.id, 30),
    model: clean(a.deviceModel, 100),
    productFamily: clean(a.productFamily, 20),
    productType: clean(a.productType, 40),
    capacity: clean(a.deviceCapacity, 20),
    colour: clean(a.color, 40),
    partNumber: clean(a.partNumber, 40),
    orderNumber: clean(a.orderNumber, 60),
    orderDate: fmtDate(a.orderDateTime, timeZone),
    purchaseSource: clean(a.purchaseSourceType, 20),
    purchaseSourceId: clean(a.purchaseSourceId, 40),
    status: clean(a.status, 20),
    addedToOrg: fmtDate(a.addedToOrgDateTime, timeZone),
    releasedFromOrg: fmtDate(a.releasedFromOrgDateTime, timeZone),
    updated: fmtDate(a.updatedDateTime, timeZone),
    ...(full
      ? {
          imei: list(a.imei),
          meid: list(a.meid),
          eid: clean(a.eid, 40),
          wifiMac: clean(a.wifiMacAddress, 40),
          bluetoothMac: clean(a.bluetoothMacAddress, 40),
          ethernetMac: list(a.ethernetMacAddress),
          mdmMigrationCapable: bool(a.isMdmMigrationCapable),
          mdmMigrationStatus: clean(a.mdmMigrationStatus, 40),
          mdmMigrationDeadline: fmtDate(a.mdmMigrationDeadlineDateTime, timeZone),
        }
      : {}),
  });
}

/** MDM server names by ID (cached for a few minutes). */
export async function serverNames(ctx: Ctx): Promise<Map<string, string>> {
  const doc = await ctx.cachedGet('/v1/mdmServers', [
    ['fields[mdmServers]', 'serverName,serverType'],
    ['limit', 1000],
  ]);
  const map = new Map<string, string>();
  for (const s of resources(doc)) map.set(s.id, clean(s.attributes.serverName, 100) ?? s.id);
  return map;
}

/** The MDM server a device is assigned to, or undefined when it is not assigned. */
async function assignedServerId(ctx: Ctx, serial: string): Promise<string | undefined> {
  const doc = await ctx.get(`/v1/orgDevices/${encodeURIComponent(serial)}/relationships/assignedServer`);
  const data = obj(doc).data;
  return data && typeof obj(data).id === 'string' ? (obj(data).id as string) : undefined;
}

function coverageOut(r: Resource, timeZone: string): Record<string, unknown> {
  const a = r.attributes;
  return compact({
    description: clean(a.description, 120),
    status: clean(a.status, 20),
    paymentType: clean(a.paymentType, 30),
    start: fmtDate(a.startDateTime, timeZone),
    end: fmtDate(a.endDateTime, timeZone),
    renewable: bool(a.isRenewable),
    cancelled: bool(a.isCanceled),
    cancelledOn: fmtDate(a.contractCancelDateTime, timeZone),
    agreementNumber: clean(a.agreementNumber, 60),
  });
}

async function coverage(ctx: Ctx, serial: string): Promise<Record<string, unknown>[]> {
  const doc = await ctx.get(`/v1/orgDevices/${encodeURIComponent(serial)}/appleCareCoverage`, [['limit', 50]]);
  return resources(doc).map((r) => coverageOut(r, ctx.timeZone));
}

/** "unavailable" text for a part of a device that could not be read. */
function unavailable(err: unknown): string {
  if (err instanceof AbmError) return `${err.kind}${err.httpStatus ? ` (HTTP ${err.httpStatus})` : ''}`;
  throw err;
}

function checkRange(args: Record<string, unknown>, after: string, before: string): void {
  if (typeof args[after] === 'string' && typeof args[before] === 'string' && (args[after] as string) >= (args[before] as string)) {
    throw new InputError(`${after} must be earlier than ${before}`);
  }
}

const SEARCH: ToolSpec = {
  name: 'abm_search_devices',
  description:
    'Find devices in an Apple Business Manager organisation: by serial numbers, order numbers, product family, purchase source ' +
    '(APPLE, RESELLER, MANUALLY_ADDED), assignment status (ASSIGNED to an MDM server or UNASSIGNED), and dates added or ordered. ' +
    'Filters combine (all must match). Shows model, order number and date, purchase source, status and dates. ' +
    'org "all" is allowed only with serials: it finds which customer owns a device. Set include_mdm_server to name each ' +
    "device's MDM server (this returns at most 50 devices). Pages: pass next_cursor back as cursor with the same filters.",
  scope: 'one_or_all',
  params: {
    serials: SERIALS(100),
    order_numbers: { type: 'list', description: 'Order numbers (at most 20).', maxItems: 20, maxLength: 60, pattern: /^[A-Za-z0-9._/-]+$/ },
    product_family: { type: 'string', description: 'Only this product family.', enum: PRODUCT_FAMILIES },
    purchase_source: { type: 'string', description: 'Only devices from this purchase source.', enum: PURCHASE_SOURCES },
    status: { type: 'string', description: 'ASSIGNED (to an MDM server) or UNASSIGNED.', enum: ['ASSIGNED', 'UNASSIGNED'] },
    added_after: { type: 'datetime', description: 'Only devices added to the organisation at or after this time.' },
    added_before: { type: 'datetime', description: 'Only devices added before this time.' },
    ordered_after: { type: 'datetime', description: 'Only devices ordered at or after this time.' },
    ordered_before: { type: 'datetime', description: 'Only devices ordered before this time.' },
    include_mdm_server: { type: 'boolean', description: 'Also name the MDM server of each assigned device (one extra request per device; limit is then at most 50).', default: false },
    limit: { type: 'int', description: 'Most devices returned (default 100).', min: 1, max: 1000, default: 100 },
    cursor: { type: 'string', description: 'next_cursor from the previous call, with the same filters.', maxLength: 500, pattern: /^[A-Za-z0-9+/=_.:-]+$/ },
  },
  check: (args, all) => {
    if (all && !args.serials) throw new InputError('org "all" needs serials: searching every customer is only for finding who owns a device.');
    if (all && args.cursor) throw new InputError('cursor needs one organisation, not "all".');
    checkRange(args, 'added_after', 'added_before');
    checkRange(args, 'ordered_after', 'ordered_before');
  },
  run: async (args, ctx) => {
    const params: Params = [['fields[orgDevices]', LIST_FIELDS]];
    if (args.serials) params.push(['filter[serialNumber]', (args.serials as string[]).join(',')]);
    if (args.order_numbers) params.push(['filter[orderNumber]', (args.order_numbers as string[]).join(',')]);
    if (args.product_family) params.push(['filter[productFamily]', args.product_family as string]);
    if (args.purchase_source) params.push(['filter[purchaseSourceType]', args.purchase_source as string]);
    if (args.status) params.push(['filter[status]', args.status as string]);
    if (args.added_after) params.push(['filter[addedToOrgDateTime][GTE]', args.added_after as string]);
    if (args.added_before) params.push(['filter[addedToOrgDateTime][LT]', args.added_before as string]);
    if (args.ordered_after) params.push(['filter[orderDateTime][GTE]', args.ordered_after as string]);
    if (args.ordered_before) params.push(['filter[orderDateTime][LT]', args.ordered_before as string]);
    if (args.cursor) params.push(['cursor', args.cursor as string]);
    // include_mdm_server costs one request per device: at most 50.
    const limit = args.include_mdm_server ? Math.min(50, args.limit as number) : (args.limit as number);
    const page = await collect(ctx, '/v1/orgDevices', params, limit, 1, limit);
    const devices = page.items.map((r) => deviceOut(r, ctx.timeZone));

    if (args.include_mdm_server && devices.length) {
      const names = await serverNames(ctx);
      for (const [i, r] of page.items.entries()) {
        if (r.attributes.status !== 'ASSIGNED') continue;
        try {
          const id = await assignedServerId(ctx, (r.attributes.serialNumber as string) ?? r.id);
          if (id) devices[i].mdmServer = { id, name: names.get(id) };
        } catch (err) {
          devices[i].mdmServer = { unavailable: unavailable(err) };
        }
      }
    }
    // A serial is reported missing only when this page is the whole result: with a cursor, or more
    // pages to come, an unlisted serial may be on another page.
    const complete = !args.cursor && !page.more && !page.nextCursor;
    const missing = args.serials && complete
      ? (args.serials as string[]).filter((s) => !devices.some((d) => d.serial === s))
      : [];
    return compact({
      count: devices.length,
      total: page.total,
      devices,
      notFound: missing.length ? missing : undefined,
      note: args.serials && !complete
        ? 'Partial result: serials not listed here may be on another page, so none is reported as not found.'
        : undefined,
      next_cursor: page.nextCursor,
      more: page.more || undefined,
    });
  },
};

const GET: ToolSpec = {
  name: 'abm_get_device',
  description:
    'Everything Apple Business Manager knows about one device, by serial number: model, order and purchase details, status, IMEI/MEID, ' +
    'MAC addresses, MDM migration state, the MDM server it is assigned to, its AppleCare and warranty coverage, and its Activation Lock ' +
    'status. org "all" finds the device in whichever customer owns it.',
  scope: 'one_or_all',
  params: {
    serial: { type: 'string', description: 'The serial number.', required: true, maxLength: 20, pattern: /^[A-Za-z0-9]{8,20}$/ },
    include_coverage: { type: 'boolean', description: 'Include AppleCare and warranty coverage (default true).', default: true },
    include_activation_lock: { type: 'boolean', description: 'Include Activation Lock status (default true).', default: true },
  },
  run: async (args, ctx) => {
    const serial = (args.serial as string).toUpperCase();
    let doc: unknown;
    try {
      doc = await ctx.get(`/v1/orgDevices/${encodeURIComponent(serial)}`);
    } catch (err) {
      // With org "all", a 404 just means another customer owns it.
      if (err instanceof AbmError && err.kind === 'not_found') return { found: false, serial };
      throw err;
    }
    const r = resource(obj(doc).data);
    const out: Record<string, unknown> = { found: true, device: deviceOut(r, ctx.timeZone, true) };

    if (r.attributes.status === 'ASSIGNED') {
      try {
        const s = resource(obj(await ctx.get(`/v1/orgDevices/${encodeURIComponent(serial)}/assignedServer`, [['fields[mdmServers]', 'serverName,serverType']])).data);
        out.mdmServer = compact({ id: s.id, name: clean(s.attributes.serverName, 100), type: clean(s.attributes.serverType, 30) });
      } catch (err) {
        out.mdmServer = { unavailable: unavailable(err) };
      }
    } else out.mdmServer = 'not assigned';

    if (args.include_coverage) {
      try {
        out.coverage = await coverage(ctx, serial);
      } catch (err) {
        out.coverage = { unavailable: unavailable(err) };
      }
    }
    if (args.include_activation_lock) {
      try {
        const a = resource(obj(await ctx.get(`/v1/orgDevices/${encodeURIComponent(serial)}/activationLockStatus`)).data).attributes;
        out.activationLock = compact({ locked: bool(a.isLocked), type: clean(a.lockType, 20) });
      } catch (err) {
        out.activationLock = { unavailable: unavailable(err) };
      }
    }
    return out;
  },
};

const APPLECARE: ToolSpec = {
  name: 'abm_get_applecare',
  description:
    'AppleCare and warranty coverage for up to 25 devices by serial number: plan, status (ACTIVE/INACTIVE), payment type, start and end ' +
    'dates, renewable, cancelled, agreement number. One request per device.',
  scope: 'one',
  params: { serials: SERIALS(25, true) },
  run: async (args, ctx) => {
    const devices: Record<string, unknown>[] = [];
    for (const serial of args.serials as string[]) {
      try {
        devices.push({ serial, coverage: await coverage(ctx, serial) });
      } catch (err) {
        if (err instanceof AbmError && err.kind === 'not_found') devices.push({ serial, notFound: true });
        else if (err instanceof AbmError && (err.kind === 'timed_out' || err.kind === 'rate_limited' || err.kind === 'auth_failed')) throw err;
        else devices.push({ serial, unavailable: unavailable(err) });
      }
    }
    return { count: devices.length, devices };
  },
};

const SUMMARY: ToolSpec = {
  name: 'abm_device_summary',
  description:
    'Counts of the devices in an organisation: total, by product family, by assignment status and by purchase source, plus each MDM ' +
    'server with its device count. Reads every device (up to 30,000); org "all" gives one summary per customer.',
  scope: 'one_or_all',
  params: {},
  run: async (_args, ctx) => {
    const page = await collect(ctx, '/v1/orgDevices', [['fields[orgDevices]', 'productFamily,status,purchaseSourceType']], 30_000, 30);
    const tally = (key: string) => {
      const out: Record<string, number> = {};
      for (const r of page.items) {
        const k = clean(r.attributes[key], 30) ?? 'unknown';
        out[k] = (out[k] ?? 0) + 1;
      }
      return out;
    };
    const { result: serverDoc } = await withFieldFallback('serverName,serverType,deviceCount', 'serverName,serverType', (fields) =>
      ctx.get('/v1/mdmServers', [
        ['fields[mdmServers]', fields],
        ['limit', 1000],
      ])
    );
    const servers = resources(serverDoc).map((s) => compact({ id: s.id, name: clean(s.attributes.serverName, 100), type: clean(s.attributes.serverType, 30), devices: num(s.attributes.deviceCount) }));
    return compact({
      devices: page.items.length,
      incomplete: page.more ? 'stopped at 30,000 devices' : undefined,
      byProductFamily: tally('productFamily'),
      byStatus: tally('status'),
      byPurchaseSource: tally('purchaseSourceType'),
      mdmServers: servers,
    });
  },
};

export const DEVICE_SPECS: ToolSpec[] = [SEARCH, GET, APPLECARE, SUMMARY];
