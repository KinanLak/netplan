// Imports a site's devices from NetBox during a collection cycle (ADR 0022,
// ADR 0023): the action reads NetBox, one mutation merges what it read into
// the inventory, so a failure half-way changes nothing.
import { v } from "convex/values";
import type { Infer } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation, internalQuery } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import type { ActionCtx, MutationCtx, QueryCtx } from "./_generated/server";
import { cycleOf } from "./lib/cycles";
import { deletePush, deletePushes } from "./netboxPush";
import { SOURCE_RETRY } from "./lib/httpRetry";
import { netboxList } from "./lib/netboxApi";
import type { Source } from "./lib/integrationProbe";
import {
  cableRow,
  cableRowAt,
  deleteDeviceCabling,
  portRowsOf,
} from "./lib/ports";
import { paced } from "./librenmsCycle";
import {
  importedCable,
  importedDevice,
  importedPort,
  netboxSettings,
  unmappedRole,
} from "./siteValidators";
import {
  absencePurgeDue,
  importSummary,
  withPlacementClock,
  newDeviceKey,
  unmappedNetBoxRoles,
  planDevicePorts,
  planNetBoxImport,
  readNetBoxCabling,
  readNetBoxDevices,
  sameImport,
} from "../src/sites/netboxImport";
import type { ImportedDevice } from "../src/sites/netboxImport";

// NetBox changes when people edit it, which is rare next to what LibreNMS
// sees, so an automatic cycle imports it at most this often.
const IMPORT_EVERY_MS = 15 * 60_000;

const IMPORTED_BY = "netbox";

/** What the cycle imports, or why it imports nothing this time. */
export const importSettings = internalQuery({
  args: { siteId: v.string(), cycleId: v.string() },
  returns: v.union(
    v.object({ due: v.literal(false), skip: v.string() }),
    v.object({
      due: v.literal(true),
      baseUrl: v.string(),
      settings: netboxSettings,
    }),
  ),
  handler: async (ctx, { siteId, cycleId }) => {
    const cycle = await cycleOf(ctx, siteId);
    if (cycle?.running?.cycleId !== cycleId)
      return { due: false as const, skip: "" };
    const row = await ctx.db
      .query("integrations")
      .withIndex("by_site_kind", (q) =>
        q.eq("siteId", siteId).eq("kind", "netbox"),
      )
      .unique();
    if (!row?.netbox?.site) {
      return {
        due: false as const,
        skip: "Aucun site NetBox choisi.",
      };
    }
    const since = Date.now() - (cycle.netboxImportedAt ?? 0);
    if (!cycle.running.manual && since < IMPORT_EVERY_MS)
      return { due: false as const, skip: "" };
    return { due: true as const, baseUrl: row.baseUrl, settings: row.netbox };
  },
});

/** Reads the site's devices from NetBox and merges them into the inventory. */
export const importFromNetBox = async (
  ctx: ActionCtx,
  siteId: string,
  cycleId: string,
  connection: Source,
): Promise<{ ok: boolean; message: string }> => {
  const wanted = await ctx.runQuery(internal.netboxImport.importSettings, {
    siteId,
    cycleId,
  });
  if (!wanted.due) return { ok: true, message: wanted.skip };
  const { settings } = wanted;
  const site = settings.site;
  // The settings changed between the connection and now.
  if (!site || wanted.baseUrl !== connection.baseUrl) {
    return { ok: true, message: "" };
  }
  const { baseUrl } = connection;

  // Every device of the site is read, so Santé can list the roles that have
  // no type yet (ADR 0039); the merge keeps the mapped ones. Without a role,
  // ports and cables are not read, and the empty import still marks absent
  // what earlier roles brought.
  const noRole = settings.roles.length === 0;
  const lists = await Promise.all(
    [
      `/api/dcim/devices/?site_id=${site.id}`,
      ...(noRole
        ? []
        : [
            `/api/dcim/interfaces/?site_id=${site.id}`,
            `/api/dcim/front-ports/?site_id=${site.id}`,
            `/api/dcim/rear-ports/?site_id=${site.id}`,
            `/api/dcim/cables/?site_id=${site.id}`,
          ]),
    ].map((path) => netboxList(connection, path, SOURCE_RETRY)),
  );
  const items = [];
  for (const list of lists) {
    if (!list.ok) return { ok: false, message: list.message };
    items.push(list.items);
  }
  const [
    devices = [],
    interfaces = [],
    frontPorts = [],
    rearPorts = [],
    cables = [],
  ] = items;

  const imported = readNetBoxDevices(devices, interfaces, settings.roles);
  const cabling = readNetBoxCabling(imported, {
    interfaces,
    frontPorts,
    rearPorts,
    cables,
  });
  // In steps, each a transaction of its own (ADR 0050): a first import of a
  // large site writes more devices, ports and cables than one takes.
  const step = { siteId, cycleId, baseUrl, settings };
  const merged = {
    imported: imported.length,
    created: 0,
    merged: 0,
    missing: 0,
    returned: 0,
    review: 0,
  };
  const written = new Map<string, { externalId: string; deviceId: string }>();
  for (let call = 0; ; call += 1) {
    const part = await paced(() =>
      ctx.runMutation(internal.netboxImport.apply, {
        ...step,
        devices: imported,
      }),
    );
    if (!part) return { ok: true, message: "" };
    for (const key of ["created", "merged", "missing", "returned"] as const) {
      merged[key] += part.counts[key];
    }
    merged.review = part.counts.review;
    for (const entry of part.written) written.set(entry.deviceId, entry);
    if (part.done) break;
    if (call >= MAX_STEP_CALLS) {
      return { ok: false, message: "Import NetBox trop volumineux." };
    }
  }
  const portsOf = Map.groupBy(cabling.ports, (port) => port.deviceExternalId);
  const ends = new Map<string, Infer<typeof portEnd>>();
  for (const batch of portBatches([...written.values()], portsOf)) {
    let left = batch;
    while (left.length > 0) {
      const devicesLeft = left;
      const part = await paced(() =>
        ctx.runMutation(internal.netboxImport.applyPorts, {
          ...step,
          devices: devicesLeft,
          ports: devicesLeft.flatMap(
            ({ externalId }) => portsOf.get(externalId) ?? [],
          ),
        }),
      );
      if (!part) return { ok: true, message: "" };
      if (part.applied === 0) {
        return { ok: false, message: "Import NetBox trop volumineux." };
      }
      for (const end of part.ends) ends.set(end.externalId, end);
      left = left.slice(part.applied);
    }
  }
  const kept = new Set<string>();
  let replacedCables = 0;
  for (let start = 0; start < cabling.cables.length; start += CABLE_BATCH) {
    const batch = cabling.cables.slice(start, start + CABLE_BATCH);
    const batchEnds = batch.flatMap(({ a, b }) =>
      [a, b].flatMap((id) => {
        const end = ends.get(id);
        return end ? [end] : [];
      }),
    );
    const laid = await paced(() =>
      ctx.runMutation(internal.netboxImport.applyCables, {
        ...step,
        cables: batch,
        ends: batchEnds,
      }),
    );
    if (!laid) return { ok: true, message: "" };
    for (const id of laid.kept) kept.add(id);
    replacedCables += laid.replaced;
  }
  // A NetBox cable the import neither laid nor kept goes, read and dropped
  // a page at a time.
  const dropped: Array<Id<"cables">> = [];
  let cursor: string | null = null;
  for (;;) {
    const from: string | null = cursor;
    const page: CablePage = await ctx.runQuery(
      internal.netboxImport.netboxCables,
      {
        siteId,
        cursor: from,
      },
    );
    for (const cable of page.cables) {
      if (!kept.has(cable.externalId)) dropped.push(cable.id);
    }
    if (page.isDone) break;
    cursor = page.continueCursor;
  }
  for (let start = 0; start < dropped.length; start += DROP_BATCH) {
    const held = await paced(() =>
      ctx.runMutation(internal.netboxImport.dropCables, {
        ...step,
        cableIds: dropped.slice(start, start + DROP_BATCH),
      }),
    );
    if (!held) return { ok: true, message: "" };
  }
  const finished = await paced(() =>
    ctx.runMutation(internal.netboxImport.finishImport, {
      ...step,
      unmappedRoles: unmappedNetBoxRoles(devices, settings.roles),
    }),
  );
  if (!finished) return { ok: true, message: "" };
  const counts = { ...merged, replacedCables };
  if (noRole && counts.missing === 0) {
    return {
      ok: true,
      message: "Aucun rôle NetBox à importer.",
    };
  }
  return { ok: true, message: importSummary(counts) };
};

/**
 * What a step of the import writes at most: a write to an existing document
 * reads it, and a transaction takes 4,096 reads and 16,000 writes.
 */
const PORT_BATCH = 2_000;
const DEVICE_BATCH = 500;
// A cable reads its NetBox row, its ports and the cables at both ends.
const CABLE_BATCH = 300;
const CABLE_PAGE = 2_000;
const DROP_BATCH = 500;
/** Calls of the device step past which an import is given up. */
const MAX_STEP_CALLS = 50;

/** The written devices, in batches of at most so many devices and ports. */
const portBatches = (
  written: ReadonlyArray<{ externalId: string; deviceId: string }>,
  portsOf: ReadonlyMap<string, ReadonlyArray<unknown>>,
) => {
  const batches: Array<Array<{ externalId: string; deviceId: string }>> = [];
  let batch: Array<{ externalId: string; deviceId: string }> = [];
  let ports = 0;
  for (const device of written) {
    const count = portsOf.get(device.externalId)?.length ?? 0;
    if (
      batch.length > 0 &&
      (batch.length >= DEVICE_BATCH || ports + count > PORT_BATCH)
    ) {
      batches.push(batch);
      batch = [];
      ports = 0;
    }
    batch.push(device);
    ports += count;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
};

const importCounts = v.object({
  imported: v.number(),
  created: v.number(),
  merged: v.number(),
  missing: v.number(),
  returned: v.number(),
  review: v.number(),
});

/**
 * What one step may read and write: a transaction takes 4,096 reads, a
 * write to an existing document reading it, and 16,000 writes.
 */
const STEP_READS = 3_000;
const STEP_WRITES = 10_000;
const stepBudget = () => {
  let reads = 0;
  let writes = 0;
  return {
    /** Counts what the next write costs; `false` once it would not fit. */
    take: (moreReads: number, moreWrites: number) => {
      if (reads + moreReads > STEP_READS || writes + moreWrites > STEP_WRITES) {
        return false;
      }
      reads += moreReads;
      writes += moreWrites;
      return true;
    },
  };
};

/** Where a NetBox port now is: its device, port and floor. */
const portEnd = v.object({
  externalId: v.string(),
  deviceId: v.string(),
  portId: v.string(),
  floorId: v.union(v.null(), v.string()),
});

/** What every step of an import names, to check it still applies. */
const importArgs = {
  siteId: v.string(),
  cycleId: v.string(),
  baseUrl: v.string(),
  settings: netboxSettings,
};

/**
 * The cycle and the NetBox settings an import step works for, while the
 * cycle still holds the site and the settings are those it read with; `null`
 * once the admin changed what the site imports, since an import of other
 * roles would remove devices the new mapping keeps.
 */
const heldImport = async (
  ctx: QueryCtx,
  args: {
    siteId: string;
    cycleId: string;
    baseUrl: string;
    settings: Infer<typeof netboxSettings>;
  },
) => {
  const cycle = await cycleOf(ctx, args.siteId);
  if (cycle?.running?.cycleId !== args.cycleId) return null;
  const row = await ctx.db
    .query("integrations")
    .withIndex("by_site_kind", (q) =>
      q.eq("siteId", args.siteId).eq("kind", "netbox"),
    )
    .unique();
  if (
    row?.baseUrl !== args.baseUrl ||
    !row.netbox ||
    !sameImport(row.netbox, args.settings)
  ) {
    return null;
  }
  return { cycle, netbox: row.netbox };
};

/**
 * Merges an import's devices and their MACs into the inventory, the first
 * of its steps (ADR 0050); `null` when it no longer applies. It writes at
 * most a step's worth and says whether it is `done`: the action calls it
 * again, and each call plans from what the base holds by then. Returns
 * which device each NetBox device it went through is now, for the ports.
 */
export const apply = internalMutation({
  args: { ...importArgs, devices: v.array(importedDevice) },
  returns: v.union(
    v.null(),
    v.object({
      counts: importCounts,
      written: v.array(
        v.object({ externalId: v.string(), deviceId: v.string() }),
      ),
      done: v.boolean(),
    }),
  ),
  handler: async (ctx, args) => {
    const { siteId, devices } = args;
    if (!(await heldImport(ctx, args))) return null;

    const inventory = await ctx.db
      .query("devices")
      .withIndex("by_site", (q) => q.eq("siteId", siteId))
      .collect();
    const plan = planNetBoxImport(
      devices,
      inventory.map((device) => ({
        id: device.objectId,
        netboxId: device.source
          ? device.source.integration === "netbox"
            ? device.source.externalId
            : null
          : undefined,
        name: device.name,
        hostname: device.hostname,
        serial: device.serial,
        macs: device.macs,
        placed: device.placement !== undefined,
        missingSince: device.source?.missingSince,
        staleId: device.source?.staleId,
      })),
    );
    const byId = new Map(inventory.map((device) => [device.objectId, device]));
    const now = Date.now();

    const budget = stepBudget();
    let missing = 0;
    let created = 0;
    let merged = 0;
    let returned = 0;
    // Out of budget while freeing MACs: the next call goes on.
    const later = () => ({
      counts: {
        imported: devices.length,
        created,
        merged,
        missing,
        returned,
        review: plan.suggest.length + plan.conflict.length,
      },
      written: [],
      done: false,
    });
    // Nothing NetBox stops returning is deleted or released here: it stays
    // bound, absent since now, until NetBox returns it or the purge takes it
    // (ADR 0039).
    for (const deviceId of plan.missing) {
      const device = byId.get(deviceId);
      if (!device?.source) continue;
      if (!budget.take(3, 2)) return later();
      missing += 1;
      await ctx.db.patch(device._id, {
        source: withPlacementClock(
          { ...device.source, missingSince: now },
          device.placement !== undefined,
          now,
        ),
        updatedAt: now,
        updatedBy: IMPORTED_BY,
      });
      // Nothing is pushed to it any more, so a failure it had is moot.
      await deletePush(ctx, deviceId);
    }

    // Every MAC the import moves is freed before any is claimed again.
    const written = [
      ...plan.update.map(({ deviceId, device }) => ({
        deviceId,
        device,
        macs: plan.macs.get(deviceId) ?? [],
      })),
      ...plan.create.map((device) => ({
        deviceId: `device:${crypto.randomUUID()}`,
        device,
        macs: plan.macs.get(newDeviceKey(device)) ?? [],
      })),
    ];
    const wasAbsent = (deviceId: string) =>
      byId.get(deviceId)?.source?.missingSince !== undefined;
    const binds = new Set(
      plan.update.filter((entry) => entry.bind).map((entry) => entry.deviceId),
    );
    // A device counts once, in the call that first writes it.
    const counted = new Set<string>();
    const count = (deviceId: string) => {
      if (counted.has(deviceId)) return;
      counted.add(deviceId);
      if (!byId.has(deviceId)) created += 1;
      else if (wasAbsent(deviceId)) returned += 1;
      else if (binds.has(deviceId)) merged += 1;
    };
    const held = new Map<string, Set<string>>();
    for (const { deviceId, device, macs } of written) {
      const kept = new Set(macs);
      // A device's rows mirror its `macs`, so only a MAC it loses is read,
      // to free it; a device the import creates has none yet.
      const existing = byId.get(deviceId);
      const before = existing?.macs ?? [];
      const mine = before.filter((mac) => kept.has(mac));
      held.set(deviceId, new Set(mine));
      const lost = before.filter((mac) => !kept.has(mac));
      if (!existing || lost.length === 0) continue;
      if (!budget.take(2 * lost.length + 1, lost.length + 1)) return later();
      for (const mac of lost) {
        const row = await ctx.db
          .query("deviceMacs")
          .withIndex("by_site_mac", (q) =>
            q.eq("siteId", siteId).eq("mac", mac),
          )
          .unique();
        if (row?.deviceId === deviceId) await ctx.db.delete(row._id);
      }
      // Freed now, and said so on the device with the rest of what NetBox
      // says of it, so that a later call need not look again and still finds
      // the device a MAC it lost had bound: every call frees some before any
      // MAC is claimed again.
      await ctx.db.patch(existing._id, {
        ...sourceFields(device, macs, now),
        macs: mine,
        updatedAt: now,
        updatedBy: IMPORTED_BY,
      });
      count(deviceId);
    }
    const through: Array<{ externalId: string; deviceId: string }> = [];
    let done = true;
    for (const { deviceId, device, macs } of written) {
      const mine = held.get(deviceId) ?? new Set<string>();
      const claimed = macs.filter((mac) => !mine.has(mac));
      const fields = sourceFields(device, macs, now);
      const existing = byId.get(deviceId);
      const writes =
        claimed.length + (!existing || changes(existing, fields) ? 1 : 0);
      if (writes > 0 && !budget.take(existing ? 1 : 0, writes)) {
        done = false;
        break;
      }
      through.push({ externalId: device.externalId, deviceId });
      count(deviceId);
      for (const mac of claimed) {
        await ctx.db.insert("deviceMacs", { siteId, mac, deviceId });
      }
      if (existing) {
        if (changes(existing, fields)) {
          await ctx.db.patch(existing._id, {
            ...fields,
            updatedAt: now,
            updatedBy: IMPORTED_BY,
          });
        }
      } else {
        await ctx.db.insert("devices", {
          objectId: deviceId,
          siteId,
          ...fields,
          metadata: {},
          updatedAt: now,
          updatedBy: IMPORTED_BY,
        });
      }
    }
    if (done) await replaceReviews(ctx, siteId, plan, now);
    return {
      counts: {
        imported: devices.length,
        created,
        merged,
        missing,
        returned,
        review: plan.suggest.length + plan.conflict.length,
      },
      written: through,
      done,
    };
  },
});

/**
 * Gives written devices NetBox's ports, the import's second step, as many
 * as a step takes: returns how many it went through, for the action to send
 * the rest again; `null` once the import no longer applies. A port that goes
 * takes its cable with it.
 */
export const applyPorts = internalMutation({
  args: {
    ...importArgs,
    devices: v.array(
      v.object({ externalId: v.string(), deviceId: v.string() }),
    ),
    ports: v.array(importedPort),
  },
  returns: v.union(
    v.null(),
    v.object({ applied: v.number(), ends: v.array(portEnd) }),
  ),
  handler: async (ctx, args) => {
    if (!(await heldImport(ctx, args))) return null;
    const wantedBy = Map.groupBy(args.ports, (port) => port.deviceExternalId);
    const budget = stepBudget();
    let applied = 0;
    // Where each NetBox port now is, for its cables: an absent device keeps
    // its ports, so their NetBox ids alone could name an older one.
    const ends: Array<Infer<typeof portEnd>> = [];
    for (const { externalId, deviceId } of args.devices) {
      const device = await ctx.db
        .query("devices")
        .withIndex("by_object_id", (q) => q.eq("objectId", deviceId))
        .unique();
      // Deleted since the devices were merged: its ports went with it.
      if (!device) {
        applied += 1;
        continue;
      }
      const rows = await portRowsOf(ctx, deviceId);
      const plan = planDevicePorts(
        deviceId,
        rows.map((row) => ({
          id: row.objectId,
          name: row.name,
          kind: row.kind,
          netboxId:
            row.source?.integration === "netbox" ? row.source.externalId : null,
        })),
        wantedBy.get(externalId) ?? [],
      );
      const rowOf = new Map(rows.map((row) => [row.objectId, row]));
      const floorId = device.placement?.floorId ?? null;
      if (
        !budget.take(
          2 + plan.remove.length * 4 + rows.length,
          plan.remove.length * 2 + plan.ports.length,
        )
      ) {
        break;
      }
      applied += 1;
      for (const portId of plan.remove) {
        const cable = await cableRowAt(ctx, portId);
        if (cable) await ctx.db.delete(cable._id);
        const row = rowOf.get(portId);
        if (row) await ctx.db.delete(row._id);
      }
      const idOf = new Map(
        plan.ports.map(({ id, port }) => [port.externalId, id] as const),
      );
      for (const { id, port, order } of plan.ports) {
        ends.push({
          externalId: port.externalId,
          deviceId,
          portId: id,
          floorId,
        });
        const fields = {
          name: port.name,
          kind: port.kind,
          order,
          rearPortId: port.rearExternalId && idOf.get(port.rearExternalId),
          source: netbox(port.externalId),
        };
        const row = rowOf.get(id);
        if (!row) {
          await ctx.db.insert("ports", {
            objectId: id,
            siteId: args.siteId,
            deviceId,
            ...fields,
            floorId,
          });
        } else if (
          row.name !== fields.name ||
          row.kind !== fields.kind ||
          row.order !== fields.order ||
          row.rearPortId !== fields.rearPortId ||
          row.source?.externalId !== port.externalId ||
          // A cable's floors come from its ports (`applyCables`).
          row.floorId !== floorId
        ) {
          await ctx.db.patch(row._id, { ...fields, floorId });
        }
      }
    }
    return { applied, ends };
  },
});

/**
 * Lays a batch of NetBox's cables between the ports `applyPorts` placed
 * (`ends`), the third step. One NetBox lays on a port with a manual cable
 * replaces it. Returns the NetBox cables it laid or kept, and how many manual
 * ones it replaced; `null` once the import no longer applies.
 */
export const applyCables = internalMutation({
  args: {
    ...importArgs,
    cables: v.array(importedCable),
    ends: v.array(portEnd),
  },
  returns: v.union(
    v.null(),
    v.object({ kept: v.array(v.string()), replaced: v.number() }),
  ),
  handler: async (ctx, args) => {
    if (!(await heldImport(ctx, args))) return null;
    const { siteId } = args;
    const now = Date.now();
    const endOf = new Map(args.ends.map((end) => [end.externalId, end]));
    const kept: Array<string> = [];
    let replaced = 0;
    for (const cable of args.cables) {
      const a = endOf.get(cable.a);
      const b = endOf.get(cable.b);
      if (!a || !b) continue;
      const row = await ctx.db
        .query("cables")
        .withIndex("by_site_source", (q) =>
          q
            .eq("siteId", siteId)
            .eq("source.integration", "netbox")
            .eq("source.externalId", cable.externalId),
        )
        .first();
      const pair = [a.portId, b.portId].sort().join(" ");
      if (row && [row.aPortId, row.bPortId].sort().join(" ") === pair) {
        kept.push(cable.externalId);
        continue;
      }
      // Each end's port as it is now: its floor may have moved since.
      const [aPort, bPort] = await Promise.all(
        [a, b].map((end) =>
          ctx.db
            .query("ports")
            .withIndex("by_object_id", (q) => q.eq("objectId", end.portId))
            .unique(),
        ),
      );
      if (!aPort || !bPort) continue;
      if (row) await ctx.db.delete(row._id);
      for (const end of [a, b]) {
        const other = await cableRowAt(ctx, end.portId);
        if (!other) continue;
        await ctx.db.delete(other._id);
        if (!other.source) replaced += 1;
      }
      await ctx.db.insert("cables", {
        ...cableRow(
          siteId,
          {
            id: `cable:${crypto.randomUUID()}`,
            a: { deviceId: a.deviceId, portId: a.portId },
            b: { deviceId: b.deviceId, portId: b.portId },
          },
          now,
          IMPORTED_BY,
        ),
        source: netbox(cable.externalId),
        // A port is on its device's floor (ADR 0048).
        aFloorId: aPort.floorId,
        bFloorId: bPort.floorId,
      });
      kept.push(cable.externalId);
    }
    return { kept, replaced };
  },
});

type CablePage = {
  cables: Array<{ id: Id<"cables">; externalId: string }>;
  continueCursor: string;
  isDone: boolean;
};

/** A page of the site's NetBox cables, by their NetBox id. */
export const netboxCables = internalQuery({
  args: { siteId: v.string(), cursor: v.union(v.null(), v.string()) },
  returns: v.object({
    cables: v.array(v.object({ id: v.id("cables"), externalId: v.string() })),
    continueCursor: v.string(),
    isDone: v.boolean(),
  }),
  handler: async (ctx, { siteId, cursor }) => {
    const page = await ctx.db
      .query("cables")
      .withIndex("by_site_source", (q) =>
        q.eq("siteId", siteId).eq("source.integration", "netbox"),
      )
      .paginate({ cursor, numItems: CABLE_PAGE });
    return {
      cables: page.page.map((cable) => ({
        id: cable._id,
        externalId: cable.source?.externalId ?? "",
      })),
      continueCursor: page.continueCursor,
      isDone: page.isDone,
    };
  },
});

/**
 * Removes NetBox cables the import neither laid nor kept, unless one
 * touches an absent device, which keeps its cabling until it comes back or
 * is purged. `false` once the import no longer applies.
 */
export const dropCables = internalMutation({
  args: { ...importArgs, cableIds: v.array(v.id("cables")) },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    if (!(await heldImport(ctx, args))) return false;
    const absent = async (deviceId: string) =>
      (
        await ctx.db
          .query("devices")
          .withIndex("by_object_id", (q) => q.eq("objectId", deviceId))
          .unique()
      )?.source?.missingSince !== undefined;
    for (const id of args.cableIds) {
      const cable = await ctx.db.get(id);
      if (!cable) continue;
      if ((await absent(cable.aDeviceId)) || (await absent(cable.bDeviceId))) {
        continue;
      }
      await ctx.db.delete(cable._id);
    }
    return true;
  },
});

/** Ends an import by dating it. `false` once it no longer applies. */
export const finishImport = internalMutation({
  args: {
    ...importArgs,
    unmappedRoles: v.optional(v.array(unmappedRole)),
  },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const held = await heldImport(ctx, args);
    if (!held) return false;
    await ctx.db.patch(held.cycle._id, {
      netboxImportedAt: Date.now(),
      netboxUnmappedRoles: {
        baseUrl: args.baseUrl,
        netboxSiteId: held.netbox.site?.id ?? 0,
        roles: args.unmappedRoles ?? [],
      },
    });
    return true;
  },
});

// Deletions per mutation, so a site with many absent devices stays within a
// mutation's limits; the rest follow in the next run.
const PURGE_BATCH = 100;

/**
 * Deletes the devices absent from NetBox for 30 days and on no floor for as
 * long, with their MACs, ports, cables and push row, as an import once did
 * at once (ADR 0039). Daily; an archived site keeps everything.
 */
export const purgeAbsent = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    for (const site of await ctx.db.query("sites").collect()) {
      if (site.archivedAt !== undefined) continue;
      await ctx.scheduler.runAfter(0, internal.netboxImport.purgeSite, {
        siteId: site.objectId,
      });
    }
    return null;
  },
});

export const purgeSite = internalMutation({
  args: { siteId: v.string() },
  returns: v.number(),
  handler: async (ctx, { siteId }) => {
    // Archived since this run was scheduled: it keeps everything (ADR 0033).
    const site = await ctx.db
      .query("sites")
      .withIndex("by_object_id", (q) => q.eq("objectId", siteId))
      .unique();
    if (!site || site.archivedAt !== undefined) return 0;
    const importedAt = (await cycleOf(ctx, siteId))?.netboxImportedAt;
    if (importedAt === undefined) return 0;
    const now = Date.now();
    const absent = (
      await ctx.db
        .query("devices")
        .withIndex("by_site_source", (q) =>
          q.eq("siteId", siteId).eq("source.integration", "netbox"),
        )
        .collect()
    ).filter((device) => device.source?.missingSince !== undefined);
    // A safety net: placement writes keep the clock, but a device written
    // otherwise still gets it.
    for (const device of absent) {
      const { source } = device;
      if (!source) continue;
      const placed = device.placement !== undefined;
      if (placed === (source.offPlanSince === undefined)) continue;
      const { offPlanSince: _, ...rest } = source;
      await ctx.db.patch(device._id, {
        source: placed ? rest : { ...source, offPlanSince: now },
      });
    }
    const due = absent.filter((device) =>
      absencePurgeDue(
        {
          placed: device.placement !== undefined,
          missingSince: device.source?.missingSince,
          offPlanSince: device.source?.offPlanSince,
        },
        importedAt,
      ),
    );
    for (const device of due.slice(0, PURGE_BATCH)) {
      await deleteDeviceMacs(ctx, device.objectId);
      await deleteDeviceCabling(ctx, device.objectId);
      await deletePush(ctx, device.objectId);
      await ctx.db.delete(device._id);
    }
    if (due.length > PURGE_BATCH) {
      await ctx.scheduler.runAfter(0, internal.netboxImport.purgeSite, {
        siteId,
      });
    }
    return Math.min(due.length, PURGE_BATCH);
  },
});

type DeviceSourceRow = NonNullable<Doc<"devices">["source"]>;

/**
 * Rewrites the binding of each device bound to the site's NetBox (`null`
 * leaves it as it is), turns every NetBox port and cable of the site manual,
 * and drops its reviews and push rows: they were about that NetBox.
 */
const releaseBindings = async (
  ctx: MutationCtx,
  siteId: string,
  rebind: (source: DeviceSourceRow) => DeviceSourceRow | undefined | null,
  stamp: Record<string, unknown> = {},
) => {
  const bound = await ctx.db
    .query("devices")
    .withIndex("by_site_source", (q) =>
      q.eq("siteId", siteId).eq("source.integration", "netbox"),
    )
    .collect();
  for (const device of bound) {
    if (!device.source) continue;
    const source = rebind(device.source);
    if (source === null) continue;
    await ctx.db.patch(device._id, { source, ...stamp });
    await unbindPorts(ctx, device.objectId);
  }
  const cables = await ctx.db
    .query("cables")
    .withIndex("by_site_source", (q) =>
      q.eq("siteId", siteId).eq("source.integration", "netbox"),
    )
    .collect();
  for (const cable of cables) {
    await ctx.db.patch(cable._id, { source: undefined });
  }
  await deleteImportReviews(ctx, siteId);
  await deletePushes(ctx, siteId);
};

/**
 * The site now reads another NetBox instance (ADR 0039): every device bound
 * to the previous one becomes absent, its binding kept for its fields and
 * date but marked `staleId`, never matched by id again, and its ports and
 * NetBox cables become manual, since their ids mean nothing in the new
 * NetBox.
 */
export const leaveNetBoxInstance = async (ctx: MutationCtx, siteId: string) => {
  const now = Date.now();
  await releaseBindings(
    ctx,
    siteId,
    ({ url: _, ...source }) =>
      source.staleId
        ? null
        : {
            ...source,
            missingSince: source.missingSince ?? now,
            staleId: true,
          },
    { updatedAt: now, updatedBy: IMPORTED_BY },
  );
};

/** The devices bound to the site's current NetBox, with their NetBox ids. */
export const linkedToNetBox = async (ctx: QueryCtx, siteId: string) =>
  (
    await ctx.db
      .query("devices")
      .withIndex("by_site_source", (q) =>
        q.eq("siteId", siteId).eq("source.integration", "netbox"),
      )
      .collect()
  ).flatMap((device) =>
    device.source && !device.source.staleId
      ? [{ externalId: device.source.externalId, name: device.name }]
      : [],
  );

/**
 * Releases the devices, ports and cables bound to the site's NetBox, which
 * become manual, and drops its pending reviews, when the site leaves NetBox
 * (« Retirer »).
 */
export const releaseNetBox = async (ctx: MutationCtx, siteId: string) => {
  await releaseBindings(ctx, siteId, () => undefined);
};

export const deleteImportReviews = async (ctx: MutationCtx, siteId: string) => {
  const rows = await ctx.db
    .query("importReviews")
    .withIndex("by_site", (q) =>
      q.eq("siteId", siteId).eq("integration", "netbox"),
    )
    .collect();
  for (const row of rows) await ctx.db.delete(row._id);
};

export const sourceFields = (
  device: ImportedDevice,
  macs: Array<string>,
  syncedAt: number,
) => ({
  type: device.type,
  name: device.name,
  serial: device.serial,
  macs,
  model: device.model,
  ip: device.ip,
  source: {
    integration: "netbox" as const,
    externalId: device.externalId,
    url: device.url,
    syncedAt,
  },
});

const OWNED = ["type", "name", "serial", "macs", "model", "ip"] as const;

/**
 * Whether NetBox changed what it owns; an unchanged device is not written, so
 * an import every 15 minutes does not wake every page showing it.
 */
const changes = (
  device: Doc<"devices">,
  fields: ReturnType<typeof sourceFields>,
) =>
  device.source?.integration !== "netbox" ||
  device.source.missingSince !== undefined ||
  device.source.externalId !== fields.source.externalId ||
  device.source.url !== fields.source.url ||
  OWNED.some(
    (key) => JSON.stringify(device[key]) !== JSON.stringify(fields[key]),
  );

const netbox = (externalId: string) => ({
  integration: "netbox" as const,
  externalId,
});

/** A released device keeps its ports as manual ones. */
const unbindPorts = async (ctx: MutationCtx, deviceId: string) => {
  for (const port of await portRowsOf(ctx, deviceId)) {
    if (port.source) await ctx.db.patch(port._id, { source: undefined });
  }
};

export const macRowsOf = async (ctx: MutationCtx, deviceId: string) =>
  await ctx.db
    .query("deviceMacs")
    .withIndex("by_device", (q) => q.eq("deviceId", deviceId))
    .collect();

const deleteDeviceMacs = async (ctx: MutationCtx, deviceId: string) => {
  for (const row of await macRowsOf(ctx, deviceId)) {
    await ctx.db.delete(row._id);
  }
};

/** The site's NetBox reviews become the ones this import left. */
const replaceReviews = async (
  ctx: MutationCtx,
  siteId: string,
  plan: ReturnType<typeof planNetBoxImport>,
  now: number,
) => {
  await deleteImportReviews(ctx, siteId);
  const reviews = [
    ...plan.suggest.map((entry) => ({ ...entry, kind: "suggestion" as const })),
    ...plan.conflict.map((entry) => ({ ...entry, kind: "conflict" as const })),
  ];
  for (const { kind, device, candidateIds } of reviews) {
    await ctx.db.insert("importReviews", {
      siteId,
      integration: "netbox",
      kind,
      device,
      candidateIds,
      updatedAt: now,
    });
  }
};
