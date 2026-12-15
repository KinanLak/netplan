// The LibreNMS step of a collection cycle (ADRs 0022 and 0023): the polled
// switches rediscover, their ports and forwarding tables are read, and each
// MAC address seen on an edge port is recorded where it was seen. A `pc` or
// `endpoint` comes online when one of its MACs is seen, and goes offline
// once none has been for two cycles; one seen at a new socket, or while on no
// floor, is placed next to it.
import { v } from "convex/values";
import type { Infer } from "convex/values";
import { internal } from "./_generated/api";
import {
  internalAction,
  internalMutation,
  internalQuery,
} from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import type { ActionCtx, MutationCtx, QueryCtx } from "./_generated/server";
import { cycleOf } from "./lib/cycles";
import { positionOf } from "./lib/devicePositions";
import { wallsAround } from "./lib/mapRegion";
import {
  claimSlot,
  placeNamer,
  recordLocated,
  recordPresence,
  SNAPSHOT_PAGE,
} from "./history";
import { macSighting } from "./historyValidators";
import { ignoredMacsOf } from "./lib/ignoredMacs";
import {
  carries,
  PRESENT_TYPES,
  staleAfterOf,
  statusFrom,
  withObservation,
} from "./lib/statuses";
import type { Observation } from "./lib/statuses";
import { toPublicDevice } from "./mapDocument";
import {
  applyMapOperation,
  getWallCollisionRect,
  loadPositionsAround,
  revisionRowOf,
} from "./mapOperations";
import type { OperationInput } from "./mapOperations";
import { pause, SOURCE_RETRY } from "./lib/httpRetry";
import { PROBE_RETRY, sourceGet } from "./lib/integrationProbe";
import type { Source } from "./lib/integrationProbe";
import { cableRowAt, portRowsOf, traceRows } from "./lib/ports";
import type {
  portWrite,
  settleItem,
  sightingWrite,
  switchResult,
} from "./siteValidators";
import { fdbTable, portNameOffer } from "./siteValidators";
import { DEFAULT_DEVICE_SIZES } from "../src/devices/deviceSizes";
import { CANVAS_DEVICE_NEAREST_POSITION_MAX_RADIUS } from "../src/lib/constants";
import { EMPTY_LIBRENMS_SETTINGS, polledSwitches } from "../src/sites/librenms";
import { spotNextToSocket } from "../src/sites/socketPlacement";
import {
  adoptedPorts,
  edgeSightings,
  ethernetNames,
  portPresence,
  freshFdb,
  freshSwitches,
  matchPorts,
  MISSES_OFFLINE,
  newestFdbEntry,
  portMoves,
  readLastDiscovered,
  readLibreNMSDeviceStatus,
  readLibreNMSFdb,
  readLibreNMSPorts,
  placeSocketOf,
  sightingSummary,
  socketMoves,
  socketSightings,
} from "../src/sites/librenmsCycle";
import type {
  FdbEntry,
  FdbTable,
  SwitchPort,
  SwitchRead,
} from "../src/sites/librenmsCycle";
import type { FloorId } from "../src/types/map";

const DISCOVERY_EVERY_MS = 5 * 60_000;
const DISCOVERY_WAIT_MS = 2 * 60_000;
const DISCOVERY_POLL_MS = 10_000;

const SIGHTED_BY = "librenms";

/** One of the map's operations, before the cycle names it. */
type AtomicMapOperationInput =
  Exclude<OperationInput, { kind: "batch" }> extends infer Operation
    ? Operation extends unknown
      ? Omit<Operation, "meta">
      : never
    : never;

const upOrDown = v.union(v.literal("up"), v.literal("down"));

export const deviceOf = async (ctx: QueryCtx, deviceId: string) =>
  await ctx.db
    .query("devices")
    .withIndex("by_object_id", (q) => q.eq("objectId", deviceId))
    .unique();

export const ownerOf = async (ctx: QueryCtx, siteId: string, mac: string) => {
  const row = await ctx.db
    .query("deviceMacs")
    .withIndex("by_site_mac", (q) => q.eq("siteId", siteId).eq("mac", mac))
    .unique();
  return row ? await deviceOf(ctx, row.deviceId) : null;
};

/**
 * Which device carries each MAC of the site, read as one range: a cycle
 * looks up every MAC it saw, and one lookup each would pass the
 * transaction's limit of 4,096 reads on a site of a few thousand pcs.
 */
export const macCarriersOf = async (ctx: QueryCtx, siteId: string) =>
  new Map(
    (
      await ctx.db
        .query("deviceMacs")
        .withIndex("by_site_mac", (q) => q.eq("siteId", siteId))
        .collect()
    ).map((row) => [row.mac, row.deviceId]),
  );

/** The site's devices whose status the network gives, by id. */
export const presentDevicesOf = async (ctx: QueryCtx, siteId: string) =>
  new Map(
    (
      await Promise.all(
        [...PRESENT_TYPES].map((type) =>
          ctx.db
            .query("devices")
            .withIndex("by_site_type", (q) =>
              q.eq("siteId", siteId).eq("type", type),
            )
            .collect(),
        ),
      )
    )
      .flat()
      .map((device) => [device.objectId, device]),
  );

const sightingRowsOf = async (ctx: QueryCtx, siteId: string) =>
  await ctx.db
    .query("macSightings")
    .withIndex("by_site_mac", (q) => q.eq("siteId", siteId))
    .collect();

/**
 * The LibreNMS devices the cycle reads, each with the switches it stands
 * for, and whether it is time to ask them to rediscover.
 */
export const cyclePlan = internalQuery({
  args: { siteId: v.string(), cycleId: v.string() },
  returns: v.union(
    v.null(),
    v.object({
      baseUrl: v.string(),
      discover: v.boolean(),
      devices: v.array(
        v.object({
          id: v.number(),
          name: v.string(),
          switchIds: v.array(v.string()),
          fdbTable: v.optional(fdbTable),
        }),
      ),
    }),
  ),
  handler: async (ctx, { siteId, cycleId }) => {
    const cycle = await cycleOf(ctx, siteId);
    if (cycle?.running?.cycleId !== cycleId) return null;
    const row = await ctx.db
      .query("integrations")
      .withIndex("by_site_kind", (q) =>
        q.eq("siteId", siteId).eq("kind", "librenms"),
      )
      .unique();
    if (!row) return null;
    const switches = new Set(
      (
        await ctx.db
          .query("devices")
          .withIndex("by_site", (q) => q.eq("siteId", siteId))
          .collect()
      )
        .filter((device) => device.type === "switch")
        .map((device) => device.objectId),
    );
    const tables = new Map(
      (cycle.librenmsTables ?? []).map(({ deviceId, table }) => [
        deviceId,
        table,
      ]),
    );
    const devices = new Map<
      number,
      {
        id: number;
        name: string;
        switchIds: Array<string>;
        fdbTable?: FdbTable;
      }
    >();
    for (const { switchId, device } of polledSwitches(
      row.librenms ?? EMPTY_LIBRENMS_SETTINGS,
    )) {
      if (!switches.has(switchId)) continue;
      const entry = devices.get(device.id) ?? {
        ...device,
        switchIds: [],
        ...(tables.has(device.id) && { fdbTable: tables.get(device.id) }),
      };
      entry.switchIds.push(switchId);
      devices.set(device.id, entry);
    }
    return {
      baseUrl: row.baseUrl,
      discover:
        Date.now() - (cycle.librenmsDiscoveryAt ?? 0) >= DISCOVERY_EVERY_MS,
      devices: [...devices.values()],
    };
  },
});

/** Notes that the cycle asks for a discovery; `false` once it lost its lease. */
export const markDiscovery = internalMutation({
  args: { siteId: v.string(), cycleId: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { siteId, cycleId }) => {
    const cycle = await cycleOf(ctx, siteId);
    if (cycle?.running?.cycleId !== cycleId) return false;
    await ctx.db.patch(cycle._id, { librenmsDiscoveryAt: Date.now() });
    return true;
  },
});

/** The ports of the switches a LibreNMS device stands for, and their cabling. */
export const switchPorts = internalQuery({
  args: { switchIds: v.array(v.string()) },
  returns: v.array(
    v.object({
      id: v.string(),
      switchId: v.string(),
      name: v.string(),
      socketId: v.union(v.null(), v.string()),
      endId: v.union(v.null(), v.string()),
      cabled: v.boolean(),
    }),
  ),
  handler: async (ctx, { switchIds }) => {
    const ports: Array<SwitchPort> = [];
    for (const switchId of switchIds) {
      for (const port of await portRowsOf(ctx, switchId)) {
        const cabled = (await cableRowAt(ctx, port.objectId)) !== null;
        const end = cabled ? (await traceRows(ctx, port)).at(-1) : undefined;
        const socket = end ? await deviceOf(ctx, end.deviceId) : null;
        ports.push({
          id: port.objectId,
          switchId,
          name: port.name,
          socketId: socket?.type === "wall-port" ? socket.objectId : null,
          endId: end?.deviceId ?? null,
          cabled,
        });
      }
    }
    return ports;
  },
});

const setStatus = async (
  ctx: MutationCtx,
  device: Doc<"devices">,
  observation: Observation,
) => {
  if (carries(device.metadata, observation)) return;
  await ctx.db.patch(device._id, {
    metadata: withObservation(device.metadata, observation),
    updatedAt: Date.now(),
    updatedBy: SIGHTED_BY,
  });
};

/**
 * The writes that set what a switch's read observed on each of its ports
 * (ADR 0025), only where it changed.
 */
const portWritesOf = async (
  ctx: QueryCtx,
  switchId: string,
  factsOf: (port: Doc<"ports">) => { status?: "up" | "down"; seen?: true },
): Promise<Array<PortWrite>> =>
  (await portRowsOf(ctx, switchId)).flatMap((port) => {
    const { status, seen } = factsOf(port);
    return port.status === status && port.seen === seen
      ? []
      : [{ portId: port._id, status: status ?? null, seen: seen ?? null }];
  });

/** What LibreNMS says of a switch it read; none when it said nothing. */
const switchObservation = (status: "up" | "down" | undefined): Observation =>
  status ? { status } : undefined;

/**
 * Sets what a switch's read observed on each of its ports (ADR 0025), only
 * where it changed: nothing clears both facts.
 */
const setPortFacts = async (
  ctx: MutationCtx,
  switchId: string,
  factsOf: (port: Doc<"ports">) => { status?: "up" | "down"; seen?: true },
) => {
  for (const port of await portRowsOf(ctx, switchId)) {
    const { status, seen } = factsOf(port);
    if (port.status === status && port.seen === seen) continue;
    await ctx.db.patch(port._id, { status, seen });
  }
};

/** The switches whose last read has grown too old and still vouches. */
export const staleReadsOf = (
  site: Doc<"sites">,
  cycle: Doc<"siteCycles">,
  now: number,
) =>
  new Set(
    (cycle.switchReads ?? [])
      .filter((read) => !read.expired && now - read.readAt > staleAfterOf(site))
      .map((read) => read.switchId),
  );

/**
 * Removes what rests on a switch read that has grown too old (ADR 0025): the
 * switch's status and its ports' facts, and the status of devices last seen
 * on it unless another switch still vouches for them. Run every minute, so it
 * holds when LibreNMS fails, the switch is no longer polled, or cycles stop.
 */
export const expireStaleReads = async (
  ctx: MutationCtx,
  site: Doc<"sites">,
  cycle: Doc<"siteCycles">,
  now: number,
) => {
  const reads = cycle.switchReads ?? [];
  const staleAfter = staleAfterOf(site);
  const stale = staleReadsOf(site, cycle, now);
  if (stale.size === 0) return;
  const next = reads.map((read): SwitchRead =>
    stale.has(read.switchId) ? { ...read, expired: true } : read,
  );
  await ctx.db.patch(cycle._id, { switchReads: next });
  // Without LibreNMS nothing rests on its reads any more: its release
  // cleared them.
  const integration = await ctx.db
    .query("integrations")
    .withIndex("by_site_kind", (q) =>
      q.eq("siteId", site.objectId).eq("kind", "librenms"),
    )
    .unique();
  if (!integration) return;
  const fresh = freshSwitches(next, now, staleAfter);
  const ports: Array<PortWrite> = [];

  for (const read of reads) {
    if (!stale.has(read.switchId)) continue;
    const device = await deviceOf(ctx, read.switchId);
    // A switch LibreNMS gave a status to has had no news since this read.
    const status = device?.metadata.status;
    if (device) {
      await setStatus(
        ctx,
        device,
        status === "up" || status === "down" || status === "stale"
          ? {
              status: "stale",
              lastSeenAt:
                status === "stale"
                  ? (device.metadata.lastSeenAt ?? read.readAt)
                  : read.readAt,
            }
          : undefined,
      );
    }
    ports.push(...(await portWritesOf(ctx, read.switchId, () => ({}))));
  }
  const rows = await sightingRowsOf(ctx, site.objectId);
  const rowOf = new Map(rows.map((row) => [row.mac, row]));
  const carrierOf = await macCarriersOf(ctx, site.objectId);
  const present = await presentDevicesOf(ctx, site.objectId);
  const settled = new Set<string>();
  const items: Array<SettleItem> = [];
  for (const row of rows) {
    if (!stale.has(row.switchId)) continue;
    // The device carrying the MAC now, which no cycle may have recorded yet,
    // and the one the last cycle saw with it. Only those the network gives a
    // status to have one to settle.
    const owners = [carrierOf.get(row.mac), row.ownerId].map((id) =>
      id === undefined ? undefined : present.get(id),
    );
    for (const owner of owners) {
      if (!owner || settled.has(owner.objectId)) continue;
      settled.add(owner.objectId);
      const observation = statusFrom(
        owner.macs,
        (mac) => rowOf.get(mac),
        fresh,
      );
      if (carries(owner.metadata, observation)) continue;
      items.push({
        deviceId: owner.objectId,
        status: { observation: observation ?? null },
      });
    }
  }
  // As many statuses and ports as the site has: applied in pages, by a
  // drain of its own.
  const pages = await storePages(
    ctx,
    site.objectId,
    integration.baseUrl,
    now,
    "expiry",
    {
      sightings: [],
      ports,
      items,
    },
  );
  if (pages.length > 0) {
    await ctx.scheduler.runAfter(0, internal.librenmsCycle.drainSettlements, {
      siteId: site.objectId,
    });
  }
};

/**
 * Places a device next to the wall socket it was seen at (ADR 0022): on the
 * socket's floor, at the free spot nearest to it on its side of the walls.
 * The move goes through the map's operations, so the server validates it as
 * a person's and the floors' revisions move. `clientId` names who moved it.
 * Returns whether it moved; a socket on no floor places nothing.
 */
export const placeNextTo = async (
  ctx: MutationCtx,
  device: Doc<"devices">,
  socketId: string,
  clientId = SIGHTED_BY,
): Promise<boolean> => {
  const socket = await positionOf(ctx, socketId);
  if (!socket) return false;
  const { floorId } = socket;
  const size =
    (await positionOf(ctx, device.objectId))?.size ??
    DEFAULT_DEVICE_SIZES[device.type];
  // The search stays within its radius of the socket, so it reads only that
  // far around it, as a map operation does (ADR 0047): a first cycle places
  // hundreds of devices, and each read of the whole floor would add up past
  // the transaction's limits.
  const reach =
    CANVAS_DEVICE_NEAREST_POSITION_MAX_RADIUS +
    Math.max(size.width, size.height);
  const region = {
    x: socket.position.x - reach,
    y: socket.position.y - reach,
    width: socket.size.width + 2 * reach,
    height: socket.size.height + 2 * reach,
  };
  const { positions } = await loadPositionsAround(
    ctx,
    floorId,
    region,
    (await revisionRowOf(ctx, floorId))?.deviceExtent,
  );
  const others = positions.filter((row) => row.deviceId !== device.objectId);
  const walls = await wallsAround(ctx, floorId, region);
  const spot = spotNextToSocket({
    floorId: floorId as FloorId,
    socket,
    size,
    others,
    walls: walls.map(getWallCollisionRect),
  });
  if (!spot) return false;

  let seq = 0;
  const apply = async (operation: AtomicMapOperationInput) => {
    seq += 1;
    const result = await applyMapOperation(ctx, {
      ...operation,
      meta: {
        opId: `${clientId}:${crypto.randomUUID()}`,
        clientId,
        clientSeq: seq,
        createdAt: Date.now(),
      },
    });
    return result.status === "applied";
  };
  if (device.placement?.floorId === floorId) {
    return await apply({
      kind: "device.patch",
      deviceId: device.objectId,
      patch: { position: spot },
    });
  }
  // An operation changes one floor, so another floor's device leaves it
  // first. Should the place be refused, it stays in the inventory, and the
  // next sighting places it again.
  if (
    device.placement &&
    !(await apply({ kind: "device.unplace", deviceId: device.objectId }))
  ) {
    return false;
  }
  return await apply({
    kind: "device.place",
    device: toPublicDevice(device, { floorId, position: spot, size }),
  });
};

/**
 * The site's cycle while `cycleId` still runs it against LibreNMS at
 * `baseUrl`. When LibreNMS was removed or moved while it was read, its
 * release already settled what the read would write, which must not come
 * back.
 */
const heldCycle = async (
  ctx: QueryCtx,
  siteId: string,
  cycleId: string,
  baseUrl: string,
) => {
  const cycle = await cycleOf(ctx, siteId);
  if (cycle?.running?.cycleId !== cycleId) return null;
  const integration = await ctx.db
    .query("integrations")
    .withIndex("by_site_kind", (q) =>
      q.eq("siteId", siteId).eq("kind", "librenms"),
    )
    .unique();
  return integration?.baseUrl === baseUrl ? { cycle, integration } : null;
};

type PortNameOffer = Infer<typeof portNameOffer>;

/**
 * How a switch would take the names LibreNMS offers it (`adoptedPorts`), as
 * long as the offer comes from the LibreNMS the site reads and its device
 * stands for the switch alone; `null` once it does not, once a person or a
 * source named its ports, or when the names would change nothing.
 */
export const portNamesPlan = async (
  ctx: QueryCtx,
  siteId: string,
  offer: PortNameOffer,
) => {
  const integration = await ctx.db
    .query("integrations")
    .withIndex("by_site_kind", (q) =>
      q.eq("siteId", siteId).eq("kind", "librenms"),
    )
    .unique();
  // A device id means nothing on another LibreNMS.
  if (integration?.baseUrl !== offer.baseUrl) return null;
  // An admin may have mapped the switch elsewhere since.
  const mapped = polledSwitches(
    integration.librenms ?? EMPTY_LIBRENMS_SETTINGS,
  ).filter(({ device }) => device.id === offer.librenmsDeviceId);
  if (mapped.length !== 1 || mapped[0]?.switchId !== offer.switchId) {
    return null;
  }
  const device = await deviceOf(ctx, offer.switchId);
  if (device?.siteId !== siteId || device.type !== "switch") return null;
  const rows = await portRowsOf(ctx, offer.switchId);
  const own = await Promise.all(
    rows.map(async (row) => ({
      id: row.objectId,
      name: row.name,
      kind: row.kind,
      order: row.order,
      cabled: (await cableRowAt(ctx, row.objectId)) !== null,
      sourced: row.source !== undefined,
    })),
  );
  const plan = adoptedPorts(offer.switchId, own, offer.names);
  const changes = plan
    ? plan.rename.length + plan.add.length + plan.remove.length
    : 0;
  return plan && changes > 0 ? { plan, rows } : null;
};

/**
 * Keeps what LibreNMS offers the switches this cycle read: a sole switch
 * whose ports still carry their default names may take LibreNMS's, once an
 * Éditeur says so (ADR 0038). A switch it did not read keeps its offer.
 */
export const offerPortNames = internalMutation({
  args: {
    siteId: v.string(),
    cycleId: v.string(),
    baseUrl: v.string(),
    readSwitchIds: v.array(v.string()),
    offers: v.array(portNameOffer),
  },
  returns: v.null(),
  handler: async (ctx, { siteId, cycleId, baseUrl, readSwitchIds, offers }) => {
    const holding = await heldCycle(ctx, siteId, cycleId, baseUrl);
    if (!holding) return null;
    const read = new Set(readSwitchIds);
    const kept = (holding.cycle.portNameOffers ?? []).filter(
      ({ switchId }) => !read.has(switchId),
    );
    for (const offer of offers) {
      if (await portNamesPlan(ctx, siteId, offer)) kept.push(offer);
    }
    const before = holding.cycle.portNameOffers ?? [];
    if (JSON.stringify(before) !== JSON.stringify(kept)) {
      await ctx.db.patch(holding.cycle._id, {
        portNameOffers: kept.length > 0 ? kept : undefined,
      });
    }
    return null;
  },
});

type SettleItem = Infer<typeof settleItem>;
type SightingWrite = Infer<typeof sightingWrite>;
type PortWrite = Infer<typeof portWrite>;
type Presence = NonNullable<NonNullable<SettleItem["status"]>["presence"]>;

/**
 * Records a cycle's sightings. A MAC not seen counts a miss when its switch
 * was read, so a LibreNMS that fails does not take devices offline, and a
 * status rests only on switches read recently enough (ADR 0025); a MAC no
 * device carries is forgotten once it is offline. Every MAC's owner is looked
 * up again, so a device that dropped a MAC, or a MAC whose device was
 * deleted, is settled too. A device seen at another socket than the last
 * time, or while on no floor, is placed next to the socket; where a person
 * put it is kept while the socket stays the same. One seen at several new
 * sockets about as recent is held: it stays, its MACs' rows say so
 * (`decided`), and a later cycle decides (ADR 0038).
 */
export const recordSightings = internalMutation({
  args: {
    siteId: v.string(),
    cycleId: v.string(),
    baseUrl: v.string(),
    /** The switches read, with the status LibreNMS gives the device. */
    readSwitches: v.array(
      v.object({
        switchId: v.string(),
        status: v.optional(upOrDown),
      }),
    ),
    /** The links LibreNMS knows of the read switches' ports. */
    links: v.array(v.object({ portId: v.string(), link: upOrDown })),
    presence: v.array(
      v.object({
        portId: v.string(),
        macs: v.array(v.string()),
        deviceId: v.optional(v.string()),
      }),
    ),
    sightings: v.array(macSighting),
    /** Every socket each MAC was seen behind (`SocketSighting`). */
    socketSightings: v.array(
      v.object({
        mac: v.string(),
        socketId: v.string(),
        updatedAt: v.optional(v.number()),
      }),
    ),
    tables: v.array(v.object({ deviceId: v.number(), table: fdbTable })),
  },
  returns: v.union(
    v.null(),
    v.object({
      seen: v.number(),
      unknown: v.number(),
      /** The pages of what the cycle decided, for `settleSightings`. */
      pending: v.array(v.id("cycleSettlements")),
      /** The snapshot slot the cycle took, for the action to write. */
      snapshot: v.optional(v.id("historySlots")),
    }),
  ),
  handler: async (
    ctx,
    {
      siteId,
      cycleId,
      baseUrl,
      readSwitches,
      links,
      presence,
      sightings,
      socketSightings: seenAtSockets,
      tables,
    },
  ) => {
    const holding = await heldCycle(ctx, siteId, cycleId, baseUrl);
    if (!holding) return null;
    const { cycle } = holding;

    const site = await ctx.db
      .query("sites")
      .withIndex("by_object_id", (q) => q.eq("objectId", siteId))
      .unique();
    if (!site) return null;

    const now = Date.now();
    const read = new Set(tables.map(({ deviceId }) => deviceId));
    const readIds = new Set(readSwitches.map(({ switchId }) => switchId));
    const reads = [
      ...(cycle.switchReads ?? []).filter(
        ({ switchId }) => !readIds.has(switchId),
      ),
      ...[...readIds].map((switchId) => ({ switchId, readAt: now })),
    ];
    await ctx.db.patch(cycle._id, {
      librenmsTables: [
        ...(cycle.librenmsTables ?? []).filter(
          ({ deviceId }) => !read.has(deviceId),
        ),
        ...tables,
      ],
      switchReads: reads,
    });
    const fresh = freshSwitches(reads, now, staleAfterOf(site));
    for (const { switchId, status } of readSwitches) {
      const device = await deviceOf(ctx, switchId);
      if (device?.type === "switch") {
        await setStatus(ctx, device, switchObservation(status));
      }
    }

    const rows = await sightingRowsOf(ctx, siteId);
    const rowOf = new Map(rows.map((row) => [row.mac, row]));
    const sightingOf = new Map(sightings.map((one) => [one.mac, one]));
    const misses = new Map<string, number>();
    for (const row of rows) {
      // Past the offline mark a further miss changes nothing.
      const missed =
        !readIds.has(row.switchId) || row.misses >= MISSES_OFFLINE
          ? row.misses
          : row.misses + 1;
      misses.set(row.mac, missed);
    }
    for (const { mac } of sightings) misses.set(mac, 0);
    const seenOn = (mac: string) => {
      const missed = misses.get(mac);
      const switchId =
        sightingOf.get(mac)?.switchId ?? rowOf.get(mac)?.switchId;
      const seenAt = sightingOf.has(mac) ? now : rowOf.get(mac)?.seenAt;
      return missed === undefined ||
        switchId === undefined ||
        seenAt === undefined
        ? undefined
        : { misses: missed, switchId, seenAt };
    };

    const carrierOf = await macCarriersOf(ctx, siteId);
    const present = await presentDevicesOf(ctx, siteId);
    // The devices whose status the cycle settles: those the network gives
    // one, carrying a MAC it saw or dropped.
    const owners = new Map<string, Doc<"devices">>();
    const dropped = new Set<string>();
    const presentOwners = new Map<string, { id: string; placed: boolean }>();
    for (const mac of misses.keys()) {
      const owner = present.get(carrierOf.get(mac) ?? "");
      if (owner && sightingOf.has(mac)) {
        presentOwners.set(mac, {
          id: owner.objectId,
          placed: owner.placement !== undefined,
        });
      }
    }
    const { moves, kept, held } = socketMoves(
      seenAtSockets,
      presentOwners,
      rows,
    );
    const ignored = await ignoredMacsOf(ctx, siteId);
    let unknown = 0;
    const writes: Array<SightingWrite> = [];
    for (const [mac, missed] of misses) {
      const ownerId = carrierOf.get(mac);
      const owner = ownerId === undefined ? undefined : present.get(ownerId);
      const row = rowOf.get(mac);
      const seen = sightingOf.get(mac);
      if (owner) owners.set(owner.objectId, owner);
      else if (ownerId === undefined && seen && !ignored.has(mac)) unknown += 1;
      if (row?.ownerId !== undefined && row.ownerId !== ownerId) {
        dropped.add(row.ownerId);
      }
      if (ownerId === undefined && missed >= MISSES_OFFLINE) {
        if (row) writes.push({ kind: "delete", rowId: row._id });
        continue;
      }
      // A row says what was seen; when the device's place follows another
      // socket, or none yet while it is held, it says that too.
      const id = owner?.objectId;
      const placeSocket =
        id === undefined ? undefined : (moves.get(id) ?? kept.get(id));
      let decided: { socketId?: string } | undefined;
      if (id !== undefined && held.has(id)) {
        const before = row ? placeSocketOf(row) : undefined;
        decided = before === undefined ? {} : { socketId: before };
      } else if (placeSocket !== undefined && seen?.socketId !== placeSocket) {
        decided = { socketId: placeSocket };
      }
      if (!row && seen) {
        writes.push({
          kind: "insert",
          mac,
          switchId: seen.switchId,
          portId: seen.portId,
          ...(seen.socketId !== undefined && { socketId: seen.socketId }),
          ...(decided && { decided }),
          seenAt: now,
          misses: missed,
          ...(ownerId !== undefined && { ownerId }),
        });
      } else if (
        row &&
        (seen || row.misses !== missed || row.ownerId !== ownerId)
      ) {
        writes.push({
          kind: "patch",
          rowId: row._id,
          misses: missed,
          ownerId: ownerId ?? null,
          ...(seen && {
            seen: {
              switchId: seen.switchId,
              portId: seen.portId,
              socketId: seen.socketId ?? null,
              decided: decided ?? null,
              seenAt: now,
            },
          }),
        });
      }
    }
    for (const deviceId of dropped) {
      const device = present.get(deviceId);
      if (device) owners.set(deviceId, device);
    }

    const seenPorts = new Set<string>();
    for (const { portId, macs, deviceId } of presence) {
      const seen = macs.some((mac) =>
        deviceId === undefined
          ? carrierOf.has(mac)
          : carrierOf.get(mac) === deviceId,
      );
      if (seen) seenPorts.add(portId);
    }
    const linkOf = new Map(links.map(({ portId, link }) => [portId, link]));
    const portWrites: Array<PortWrite> = [];
    for (const switchId of readIds) {
      portWrites.push(
        ...(await portWritesOf(ctx, switchId, (port) => ({
          status: linkOf.get(port.objectId),
          ...(seenPorts.has(port.objectId) && { seen: true }),
        }))),
      );
    }

    // What each device's sightings change for it, like every write above,
    // waits in `cycleSettlements`, applied a page at a time (`applyPage`).
    const work = new Map<string, SettleItem>();
    const itemOf = (deviceId: string) => {
      const item = work.get(deviceId) ?? { deviceId };
      work.set(deviceId, item);
      return item;
    };
    for (const [deviceId, socketId] of moves) {
      const device = owners.get(deviceId);
      if (device) {
        itemOf(deviceId).moveTo = {
          socketId,
          from: device.placement?.floorId ?? null,
        };
      }
    }
    // The history follows the map: a device seen at a socket is located
    // where the cycle moved it, on the port it was seen at there, whatever
    // port its rows last saw; one kept or held is not located at all.
    for (const one of sightings) {
      const id = presentOwners.get(one.mac)?.id;
      if (id === undefined || work.get(id)?.located) continue;
      if (one.socketId !== undefined && moves.get(id) === one.socketId) {
        itemOf(id).located = { sighting: one, unlessLast: true };
      }
    }
    const located = sightings.filter(({ mac }) => {
      const id = presentOwners.get(mac)?.id;
      return (
        id === undefined || !(held.has(id) || kept.has(id) || moves.has(id))
      );
    });
    for (const [deviceId, { seen, first }] of portMoves(
      located,
      presentOwners,
      rows,
    )) {
      if (owners.has(deviceId)) {
        itemOf(deviceId).located = { sighting: seen, unlessLast: first };
      }
    }

    for (const device of owners.values()) {
      // A device left with no MAC a fresh read saw has no status from the
      // network any more.
      const observation = statusFrom(device.macs, seenOn, fresh);
      if (carries(device.metadata, observation)) continue;
      const status = observation?.status;
      let event: Presence | undefined;
      if (status === "up") {
        event = { kind: "online" };
      } else if (status === "down") {
        const lastSeenAt = Math.max(
          ...device.macs.map((mac) => rowOf.get(mac)?.seenAt ?? 0),
        );
        event = {
          kind: "offline",
          ...(lastSeenAt > 0 && { lastSeenAt }),
        };
      }
      itemOf(device.objectId).status = {
        observation: observation ?? null,
        ...(event && { presence: event }),
      };
    }
    const pending = await storePages(ctx, siteId, baseUrl, now, "cycle", {
      sightings: writes,
      ports: portWrites,
      items: [...work.values()],
    });
    const snapshot =
      sightings.length > 0 ? await claimSlot(ctx, site, now) : null;
    return {
      seen: sightingOf.size,
      unknown,
      pending,
      ...(snapshot && { snapshot }),
    };
  },
});

/**
 * Applies a page of what a cycle or an expiry decided (ADR 0049): sighting
 * rows, port facts, then each device's place, history and status. The page
 * goes once applied; one decided from a LibreNMS the site no longer reads
 * goes unapplied. A decision a person or a source overtook since is left: a
 * device placed or moved since stays where it is, a device changed since
 * keeps its status until the next cycle, and a row or port gone since is
 * not brought back.
 */
const applyPage = async (ctx: MutationCtx, page: Doc<"cycleSettlements">) => {
  const settled = { placed: 0, online: 0, offline: 0 };
  await ctx.db.delete(page._id);
  const integration = await ctx.db
    .query("integrations")
    .withIndex("by_site_kind", (q) =>
      q.eq("siteId", page.siteId).eq("kind", "librenms"),
    )
    .unique();
  if (integration?.baseUrl !== page.baseUrl) return settled;
  // An archived site is not collected, nor written by what was collected;
  // its statuses still expire (ADR 0033).
  const site = await ctx.db
    .query("sites")
    .withIndex("by_object_id", (q) => q.eq("objectId", page.siteId))
    .unique();
  if (site?.archivedAt !== undefined && page.from === "cycle") return settled;
  const { at } = page;

  for (const write of page.sightings) {
    if (write.kind === "insert") {
      const { kind: _, ...row } = write;
      // One row per MAC, should two decisions ever insert it.
      const existing = await ctx.db
        .query("macSightings")
        .withIndex("by_site_mac", (q) =>
          q.eq("siteId", page.siteId).eq("mac", row.mac),
        )
        .unique();
      if (existing)
        await ctx.db.replace(existing._id, { siteId: page.siteId, ...row });
      else await ctx.db.insert("macSightings", { siteId: page.siteId, ...row });
      continue;
    }
    if (!(await ctx.db.get(write.rowId))) continue;
    if (write.kind === "delete") {
      await ctx.db.delete(write.rowId);
      continue;
    }
    const { seen } = write;
    await ctx.db.patch(write.rowId, {
      misses: write.misses,
      ownerId: write.ownerId ?? undefined,
      ...(seen && {
        switchId: seen.switchId,
        portId: seen.portId,
        socketId: seen.socketId ?? undefined,
        decided: seen.decided ?? undefined,
        seenAt: seen.seenAt,
      }),
    });
  }
  for (const { portId, status, seen } of page.ports) {
    if (!(await ctx.db.get(portId))) continue;
    await ctx.db.patch(portId, {
      status: status ?? undefined,
      seen: seen ?? undefined,
    });
  }

  const placeOf = placeNamer(ctx);
  for (const { deviceId, moveTo, located, status } of page.items) {
    let device = await deviceOf(ctx, deviceId);
    if (!device) continue;
    // An expiry is applied before any later cycle decides, and the read it
    // rests on is marked expired: nothing would expire the status again.
    const unchanged = page.from === "expiry" || device.updatedAt <= at;
    // A device moved since is left where it is, and not located at the
    // socket the move was for: its history follows the map.
    const overtaken =
      moveTo !== undefined &&
      ((device.placement?.floorId ?? null) !== moveTo.from ||
        ((await positionOf(ctx, deviceId))?.updatedAt ?? 0) > at);
    if (
      moveTo &&
      !overtaken &&
      (await placeNextTo(ctx, device, moveTo.socketId))
    ) {
      settled.placed += 1;
      device = (await deviceOf(ctx, deviceId)) ?? device;
    }
    if (located && !overtaken) {
      await recordLocated(ctx, device, await placeOf(located.sighting), at, {
        unlessLast: located.unlessLast,
      });
    }
    if (!status || !unchanged) continue;
    const next = status.observation ?? undefined;
    if (carries(device.metadata, next)) continue;
    await setStatus(ctx, device, next);
    const { presence } = status;
    if (!presence) continue;
    settled[presence.kind === "online" ? "online" : "offline"] += 1;
    await recordPresence(ctx, device, presence.kind, at, presence.lastSeenAt);
  }
  return settled;
};

const pagesOfSite = (ctx: QueryCtx, siteId: string) =>
  ctx.db
    .query("cycleSettlements")
    .withIndex("by_site", (q) => q.eq("siteId", siteId));

/** Applies one page a cycle's action holds the id of; counts what it did. */
export const settleSightings = internalMutation({
  args: { pageId: v.id("cycleSettlements") },
  returns: v.object({
    placed: v.number(),
    online: v.number(),
    offline: v.number(),
  }),
  handler: async (ctx, { pageId }) => {
    const page = await ctx.db.get(pageId);
    return page
      ? await applyPage(ctx, page)
      : { placed: 0, online: 0, offline: 0 };
  },
});

/** Whether a site has pages left to apply. */
export const hasPendingSettlements = async (ctx: QueryCtx, siteId: string) =>
  (await pagesOfSite(ctx, siteId).first()) !== null;

/** The pages a site has left, oldest first. */
export const pendingSettlements = internalQuery({
  args: { siteId: v.string() },
  returns: v.array(v.id("cycleSettlements")),
  handler: async (ctx, { siteId }) =>
    (await pagesOfSite(ctx, siteId).collect()).map((page) => page._id),
});

/** Drops a page that cannot be applied, so it holds nothing up. */
export const dropSettlement = internalMutation({
  args: { pageId: v.id("cycleSettlements") },
  returns: v.null(),
  handler: async (ctx, { pageId }) => {
    if (await ctx.db.get(pageId)) await ctx.db.delete(pageId);
    return null;
  },
});

const isRateRefusal = (error: unknown) =>
  String(error).includes("TooManyWrites");

/**
 * Applies pages in order and counts what they did. A page the deployment
 * still refuses, for its write rate or otherwise, stops the run and waits,
 * with the rest, for the cron's drain; a page whose own code fails would
 * fail every time, so it is dropped rather than left to hold the site up.
 */
const applyPending = async (
  ctx: ActionCtx,
  pageIds: ReadonlyArray<Id<"cycleSettlements">>,
) => {
  const counts = { placed: 0, online: 0, offline: 0 };
  for (const pageId of pageIds) {
    try {
      const settled = await paced(() =>
        ctx.runMutation(internal.librenmsCycle.settleSightings, { pageId }),
      );
      counts.placed += settled.placed;
      counts.online += settled.online;
      counts.offline += settled.offline;
    } catch (error) {
      // Only the page's own code failing fails every time; the backend
      // refusing or failing is waited out like the write rate.
      if (!String(error).includes("Uncaught")) {
        return { ...counts, done: false };
      }
      console.error("A collection page could not be applied", error);
      await ctx.runMutation(internal.librenmsCycle.dropSettlement, { pageId });
    }
  }
  return { ...counts, done: true };
};

/**
 * Applies a site's pages while no cycle runs there: those of an expiry,
 * which no action follows, and those an action left.
 */
export const drainSettlements = internalAction({
  args: { siteId: v.string() },
  returns: v.null(),
  handler: async (ctx, { siteId }) => {
    await applyPending(
      ctx,
      await ctx.runQuery(internal.librenmsCycle.pendingSettlements, {
        siteId,
      }),
    );
    return null;
  },
});

/**
 * Runs one of a cycle's follow-up writes, waiting for the deployment when it
 * refuses more writes this second: a self-hosted backend takes 4 MiB a
 * second, which a first cycle on a large site writes in pages back to back.
 */
export const paced = async <T>(
  write: () => Promise<T>,
  wait = pause,
): Promise<T> => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await write();
    } catch (error) {
      if (attempt >= WRITE_ATTEMPTS || !isRateRefusal(error)) {
        throw error;
      }
      await wait(attempt * 1_000);
    }
  }
};
const WRITE_ATTEMPTS = 6;

/**
 * What a page may hold, in reads: a transaction takes 4,096, and a write to
 * an existing document reads it first. A placement reads around its socket
 * and plans a move through the map's operations.
 */
const PAGE_READS = 2_000;
const READS_PER_PLACEMENT = 100;

const itemReads = (item: SettleItem) =>
  (item.moveTo ? READS_PER_PLACEMENT : 2) +
  (item.located ? 6 : 0) +
  (item.status ? 3 : 0);

type PageContent = {
  sightings: Array<SightingWrite>;
  ports: Array<PortWrite>;
  items: Array<SettleItem>;
};

/**
 * Stores what a cycle or an expiry decided as pages of at most `PAGE_READS`
 * reads each, and returns their ids in the order to apply them.
 */
const storePages = async (
  ctx: MutationCtx,
  siteId: string,
  baseUrl: string,
  at: number,
  from: "cycle" | "expiry",
  content: PageContent,
) => {
  const pages: Array<PageContent> = [];
  let page: PageContent = { sightings: [], ports: [], items: [] };
  let reads = 0;
  const close = () => {
    if (reads === 0) return;
    pages.push(page);
    page = { sightings: [], ports: [], items: [] };
    reads = 0;
  };
  for (const write of content.sightings) {
    if (reads + 2 > PAGE_READS) close();
    page.sightings.push(write);
    reads += 2;
  }
  for (const write of content.ports) {
    if (reads + 2 > PAGE_READS) close();
    page.ports.push(write);
    reads += 2;
  }
  for (const item of content.items) {
    const cost = itemReads(item);
    if (reads + cost > PAGE_READS) close();
    page.items.push(item);
    reads += cost;
  }
  close();
  const ids = [];
  for (const one of pages) {
    ids.push(
      await ctx.db.insert("cycleSettlements", {
        siteId,
        baseUrl,
        at,
        from,
        ...one,
      }),
    );
  }
  return ids;
};

/**
 * Forgets where the network saw the site's MAC addresses, and the statuses
 * it gave their devices and switches: without LibreNMS nothing would update
 * them.
 */
export const releaseLibreNMS = async (ctx: MutationCtx, siteId: string) => {
  const settled = new Set<string>();
  const carrierOf = await macCarriersOf(ctx, siteId);
  const present = await presentDevicesOf(ctx, siteId);
  for (const row of await sightingRowsOf(ctx, siteId)) {
    const owners = [carrierOf.get(row.mac), row.ownerId].map((id) =>
      id === undefined ? undefined : present.get(id),
    );
    for (const owner of owners) {
      if (!owner || settled.has(owner.objectId)) continue;
      settled.add(owner.objectId);
      if (owner.metadata.status) await setStatus(ctx, owner, undefined);
    }
    await ctx.db.delete(row._id);
  }
  await deleteSettlements(ctx, siteId);
  const cycle = await cycleOf(ctx, siteId);
  if (!cycle) return;
  if (cycle.portNameOffers) {
    await ctx.db.patch(cycle._id, { portNameOffers: undefined });
  }
  for (const { switchId } of cycle.switchReads ?? []) {
    const device = await deviceOf(ctx, switchId);
    if (device) await setStatus(ctx, device, undefined);
    await setPortFacts(ctx, switchId, () => ({}));
  }
  if (cycle.librenmsTables || cycle.switchReads) {
    await ctx.db.patch(cycle._id, {
      librenmsTables: undefined,
      switchReads: undefined,
    });
  }
};

/** Deletes a site's sightings along with the site. */
export const deleteSightings = async (ctx: MutationCtx, siteId: string) => {
  for (const row of await sightingRowsOf(ctx, siteId)) {
    await ctx.db.delete(row._id);
  }
  await deleteSettlements(ctx, siteId);
};

/** Drops the work a site's sightings left to settle. */
const deleteSettlements = async (ctx: MutationCtx, siteId: string) => {
  for (const page of await ctx.db
    .query("cycleSettlements")
    .withIndex("by_site", (q) => q.eq("siteId", siteId))
    .collect()) {
    await ctx.db.delete(page._id);
  }
};

type LibreNMSRead = (path: string) => ReturnType<typeof sourceGet>;

type SwitchResult = Infer<typeof switchResult>;

/**
 * The note for a device LibreNMS answers 404 for: it was deleted there.
 * Santé puts the way out, a link to the switch mapping, under it.
 */
export const MISSING_NOTE = "N'existe plus dans LibreNMS (404).";

// A 404 on a device's own path says the device is gone, not the API.
const deviceFailure = (answer: { message: string; status?: number }) =>
  answer.status === 404 ? MISSING_NOTE : answer.message;

/**
 * Asks each device to rediscover and waits, up to two minutes, until
 * LibreNMS records a new discovery for each. LibreNMS clears a device's
 * `last_discovered` when asked and sets it once done. Returns the devices
 * that finished, and why LibreNMS refused to start one.
 *
 * A busy LibreNMS (a 5xx, a 429, a timeout) or a discovery still running is
 * ordinary noise: the tables are read anyway, their switch's line says
 * quietly they were not refreshed, and the next cycle asks again. Only a
 * token without the right to ask, which lasts until an admin changes it, is
 * worth a note. Neither fails the collection, which the reads alone decide.
 */
const rediscover = async (
  readOnce: LibreNMSRead,
  trigger: LibreNMSRead,
  devices: ReadonlyArray<{ id: number; name: string }>,
): Promise<{
  refusals: Map<number, string>;
  finished: Set<number>;
}> => {
  const refusals = new Map<number, string>();
  const before = new Map<number, string | null>();
  for (const device of devices) {
    // A device that does not answer here is the reads' to report.
    const current = await readOnce(`/api/v0/devices/${device.id}`);
    if (!current.ok) continue;
    const asked = await trigger(`/api/v0/devices/${device.id}/discover`);
    if (!asked.ok && (asked.status === 401 || asked.status === 403)) {
      refusals.set(device.id, `Découverte refusée (${asked.status}).`);
    }
    // An answer other than a server error says the request did not start
    // one; a timeout or a 5xx may have, and only waiting tells.
    if (!asked.ok && asked.status !== undefined && asked.status < 500) {
      continue;
    }
    before.set(device.id, readLastDiscovered(current.body));
  }
  const asked = new Set(before.keys());
  const deadline = Date.now() + DISCOVERY_WAIT_MS;
  while (before.size > 0) {
    for (const [id, last] of before) {
      const answer = await readOnce(`/api/v0/devices/${id}`);
      const now = answer.ok ? readLastDiscovered(answer.body) : null;
      if (now !== null && now !== last) before.delete(id);
    }
    if (before.size === 0 || Date.now() + DISCOVERY_POLL_MS > deadline) break;
    await pause(DISCOVERY_POLL_MS);
  }
  const finished = new Set([...asked].filter((id) => !before.has(id)));
  return { refusals, finished };
};

/** Reads the polled switches from LibreNMS and records what they saw. */
export const collectFromLibreNMS = async (
  ctx: ActionCtx,
  siteId: string,
  cycleId: string,
  connection: Source,
): Promise<{
  ok: boolean;
  message: string;
  switches?: Array<SwitchResult>;
}> => {
  const plan = await ctx.runQuery(internal.librenmsCycle.cyclePlan, {
    siteId,
    cycleId,
  });
  // The address changed since the connection was opened.
  if (!plan || plan.baseUrl !== connection.baseUrl) {
    return { ok: true, message: "" };
  }
  const read: LibreNMSRead = async (path) =>
    await sourceGet(connection, path, SOURCE_RETRY);
  const readOnce: LibreNMSRead = async (path) =>
    await sourceGet(connection, path, PROBE_RETRY);
  // Asking for a discovery has an effect: a retry could ask again at once.
  const trigger: LibreNMSRead = async (path) =>
    await sourceGet(connection, path, {
      ...PROBE_RETRY,
      attempts: 1,
    });

  // What each device's line in the step says after its name.
  const notes = new Map<number, Array<string>>();
  const macTables = new Map<number, "undated" | "stale">();
  // A device whose three reads fail the same way gets one note.
  const note = (deviceId: number, phrase: string) => {
    const current = notes.get(deviceId) ?? [];
    if (!current.includes(phrase)) notes.set(deviceId, [...current, phrase]);
  };
  const failed = new Set<number>();
  let finished = new Set<number>();
  // Asked for a discovery this cycle that did not finish.
  let missed = new Set<number>();
  // What a switch's table looked like before its discovery, when no earlier
  // read says it: the only way to tell, on a first read, a discovery that
  // refreshed nothing.
  const before = new Map<number, FdbTable>();
  if (
    plan.discover &&
    plan.devices.length > 0 &&
    (await ctx.runMutation(internal.librenmsCycle.markDiscovery, {
      siteId,
      cycleId,
    }))
  ) {
    for (const device of plan.devices) {
      if (device.fdbTable) continue;
      const answer = await readOnce(`/api/v0/devices/${device.id}/fdb`);
      const newest = answer.ok
        ? newestFdbEntry(readLibreNMSFdb(answer.body))
        : null;
      if (newest !== null) before.set(device.id, { newest });
    }
    const discovery = await rediscover(readOnce, trigger, plan.devices);
    finished = discovery.finished;
    missed = new Set(
      plan.devices.map(({ id }) => id).filter((id) => !finished.has(id)),
    );
    for (const [deviceId, reason] of discovery.refusals) {
      note(deviceId, reason);
    }
  }

  const readSwitches: Array<{ switchId: string; status?: "up" | "down" }> = [];
  const fdb: Array<FdbEntry> = [];
  const tables: Array<{ deviceId: number; table: FdbTable }> = [];
  const matched = new Map<number, string>();
  const links: Array<{ portId: string; link: "up" | "down" }> = [];
  const ports: Array<SwitchPort> = [];
  const offers: Array<PortNameOffer> = [];
  let readCount = 0;
  for (const device of plan.devices) {
    const [state, portList, fdbList] = await Promise.all([
      read(`/api/v0/devices/${device.id}`),
      read(
        `/api/v0/devices/${device.id}/ports?columns=port_id,ifIndex,ifName,ifDescr,ifType,ifOperStatus`,
      ),
      read(`/api/v0/devices/${device.id}/fdb`),
    ]);
    if (!state.ok || !portList.ok || !fdbList.ok) {
      failed.add(device.id);
      const reason = [state, portList, fdbList].find(
        (answer): answer is Extract<typeof answer, { ok: false }> => !answer.ok,
      );
      if (reason) note(device.id, deviceFailure(reason));
      continue;
    }
    const status = readLibreNMSDeviceStatus(state.body) ?? undefined;
    for (const switchId of device.switchIds) {
      readSwitches.push({ switchId, ...(status && { status }) });
    }
    const { switchIds } = device;
    const own = await ctx.runQuery(internal.librenmsCycle.switchPorts, {
      switchIds,
    });
    const librenmsPorts = readLibreNMSPorts(portList.body);
    const names = ethernetNames(librenmsPorts);
    // A LibreNMS device standing for several switches does not say which of
    // its ports is whose. Until an Éditeur adopts the names, default names
    // match none of LibreNMS's ports.
    const sole = switchIds.length === 1 ? switchIds[0] : undefined;
    if (
      sole !== undefined &&
      names.length > 0 &&
      own.length > 0 &&
      own.every(({ name }) => /^\d+$/.test(name))
    ) {
      offers.push({
        baseUrl: connection.baseUrl,
        switchId: sole,
        librenmsDeviceId: device.id,
        names,
      });
    }
    const linkOf = new Map(librenmsPorts.map(({ id, link }) => [id, link]));
    // LibreNMS numbers ports across all its devices, so the maps merge.
    for (const [portId, ownId] of matchPorts(librenmsPorts, own)) {
      matched.set(portId, ownId);
      const link = linkOf.get(portId);
      if (link) links.push({ portId: ownId, link });
    }
    const entries = readLibreNMSFdb(fdbList.body);
    const { fresh, table } = freshFdb(
      entries,
      device.fdbTable ?? before.get(device.id),
      finished.has(device.id)
        ? "finished"
        : missed.has(device.id)
          ? "missed"
          : "none",
    );
    if (table) tables.push({ deviceId: device.id, table });
    // Both recover by themselves with the next discovery that dates or
    // refreshes the table, so they are said quietly rather than noted.
    if (entries.length > 0 && !table) macTables.set(device.id, "undated");
    else if (entries.length > 0 && (fresh.length === 0 || table?.unrefreshed)) {
      macTables.set(device.id, "stale");
    }
    fdb.push(...fresh);
    ports.push(...own);
    readCount += 1;
  }

  await paced(() =>
    ctx.runMutation(internal.librenmsCycle.offerPortNames, {
      siteId,
      cycleId,
      baseUrl: connection.baseUrl,
      readSwitchIds: readSwitches.map(({ switchId }) => switchId),
      offers,
    }),
  );
  // A page an earlier cycle decided and did not apply goes first: this
  // cycle decides from the rows it writes.
  const left = await applyPending(
    ctx,
    await ctx.runQuery(internal.librenmsCycle.pendingSettlements, { siteId }),
  );
  // Deciding from rows those pages have yet to write would write them twice.
  if (!left.done) {
    return { ok: false, message: "Écritures en attente : collecte reportée." };
  }
  const sightings = edgeSightings(fdb, matched, ports);
  const recorded = await paced(() =>
    ctx.runMutation(internal.librenmsCycle.recordSightings, {
      siteId,
      cycleId,
      baseUrl: connection.baseUrl,
      readSwitches,
      links,
      presence: portPresence(fdb, matched, ports),
      sightings,
      socketSightings: socketSightings(fdb, matched, ports),
      tables,
    }),
  );
  if (!recorded) return { ok: true, message: "" };
  const { snapshot, pending, ...seen } = recorded;
  if (snapshot) {
    // From what this cycle read, so a later cycle cannot mix into it.
    for (let start = 0; start < sightings.length; start += SNAPSHOT_PAGE) {
      const end = start + SNAPSHOT_PAGE;
      await paced(() =>
        ctx.runMutation(internal.history.captureSlot, {
          slotId: snapshot,
          sightings: sightings.slice(start, end),
          ...(end >= sightings.length && { total: sightings.length }),
        }),
      );
    }
  }
  const { done: _, ...settled } = await applyPending(ctx, pending);
  const counts = { ...seen, ...settled };
  if (plan.devices.length === 0) {
    return { ok: true, message: "Aucun switch associé." };
  }
  const switches = plan.devices.map((device) => {
    const deviceNotes = notes.get(device.id) ?? [];
    const macTable = macTables.get(device.id);
    return {
      name: device.name,
      ok: !failed.has(device.id),
      notes: deviceNotes,
      ...(deviceNotes.includes(MISSING_NOTE) && { missing: true }),
      ...(macTable && { macTable }),
    };
  });
  // Each switch's own trouble is in `switches`; the step says how many.
  return {
    ok: failed.size === 0,
    message: sightingSummary({
      switches: readCount,
      polled: plan.devices.length,
      ...counts,
    }),
    switches,
  };
};
