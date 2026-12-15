import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import {
  deviceIdentityFields,
  deviceMetadata,
  devicePlacement,
  deviceSource,
  deviceStatus,
  portKind,
  position,
  size,
  sourceRef,
  wallColor,
} from "./mapValidators";
import { deviceEventKind, historyPlace } from "./historyValidators";
import {
  connectionCheck,
  cycleRun,
  encryptedSecret,
  fdbTable,
  importedDevice,
  integrationKind,
  librenmsSettings,
  netboxSettings,
  portNameOffer,
  pushedValues,
  pushRun,
  runningCycle,
  portWrite,
  runningPush,
  settleItem,
  sightingWrite,
  switchRead,
  unmappedRole,
} from "./siteValidators";

export default defineSchema({
  sites: defineTable({
    objectId: v.string(),
    name: v.string(),
    timezone: v.string(),
    /** Minutes between two cycles, day and night alike (ADR 0038). */
    intervalMinutes: v.number(),
    automaticRefresh: v.boolean(),
    manualRefresh: v.boolean(),
    /** Hidden from the picker, read only and not collected (ADR 0033). */
    archivedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  }).index("by_object_id", ["objectId"]),

  // At most one per site and tool, so the pair is its identity.
  integrations: defineTable({
    siteId: v.string(),
    kind: integrationKind,
    baseUrl: v.string(),
    enabled: v.boolean(),
    token: encryptedSecret,
    /** Sends the token to whatever certificate answers (ADR 0028). */
    ignoreCertificateErrors: v.optional(v.boolean()),
    lastCheck: v.optional(connectionCheck),
    /** NetBox only: what the site imports from it. */
    netbox: v.optional(netboxSettings),
    /** LibreNMS only: the device each polled switch stands for. */
    librenms: v.optional(librenmsSettings),
    updatedAt: v.number(),
  }).index("by_site_kind", ["siteId", "kind"]),

  // A site's collection cycles (ADR 0023), apart from the site so that a
  // cycle every five minutes does not wake every reader of its settings.
  siteCycles: defineTable({
    siteId: v.string(),
    nextRunAt: v.number(),
    /** Failed cycles in a row, which space out the next ones. */
    failures: v.number(),
    running: v.optional(runningCycle),
    last: v.optional(cycleRun),
    /**
     * When the last cycle in which every source answered started: the data
     * is as fresh as that (ADR 0026).
     */
    lastSuccessAt: v.optional(v.number()),
    /** NetBox changes slowly: it is imported every 15 minutes (ADR 0023). */
    netboxImportedAt: v.optional(v.number()),
    /**
     * The NetBox site's roles no type is chosen for, for Santé (ADR 0039),
     * with the NetBox and site they were counted in.
     */
    netboxUnmappedRoles: v.optional(
      v.object({
        baseUrl: v.string(),
        netboxSiteId: v.number(),
        roles: v.array(unmappedRole),
      }),
    ),
    /** LibreNMS is asked to rediscover at most every 5 minutes (ADR 0023). */
    librenmsDiscoveryAt: v.optional(v.number()),
    /** What the last read of each LibreNMS device's forwarding table left. */
    librenmsTables: v.optional(
      v.array(v.object({ deviceId: v.number(), table: fdbTable })),
    ),
    /** When each polled switch was last read; statuses rest on it (ADR 0025). */
    switchReads: v.optional(v.array(switchRead)),
    /**
     * The port names LibreNMS offers a switch whose ports still carry their
     * default names, for an Éditeur to adopt (ADR 0038).
     */
    portNameOffers: v.optional(v.array(portNameOffer)),
    /** The push run to NetBox that follows a cycle (ADR 0027). */
    pushRunning: v.optional(runningPush),
    lastPush: v.optional(pushRun),
  }).index("by_site", ["siteId"]),

  buildings: defineTable({
    objectId: v.string(),
    siteId: v.string(),
    name: v.string(),
    order: v.number(),
  })
    .index("by_object_id", ["objectId"])
    .index("by_site", ["siteId", "order"]),

  floors: defineTable({
    objectId: v.string(),
    buildingId: v.string(),
    name: v.string(),
    order: v.number(),
  })
    .index("by_object_id", ["objectId"])
    .index("by_building", ["buildingId", "order"]),

  // The site inventory (ADR 0022): a device without a placement is known but
  // not on any floor.
  devices: defineTable({
    objectId: v.string(),
    siteId: v.string(),
    ...deviceIdentityFields,
    placement: v.optional(devicePlacement),
    source: v.optional(deviceSource),
    metadata: deviceMetadata,
    updatedAt: v.number(),
    updatedBy: v.string(),
  })
    .index("by_object_id", ["objectId"])
    .index("by_site", ["siteId"])
    // The cycle reads a site's pcs and endpoints, not its sockets and switches.
    .index("by_site_type", ["siteId", "type"])
    .index("by_floor", ["placement.floorId"])
    .index("by_site_source", [
      "siteId",
      "source.integration",
      "source.externalId",
    ]),

  // Where a placed device stands on its floor, one row per device with a
  // placement (ADR 0046). Apart from the device, so that a drag rewrites
  // this row only and wakes nothing that reads the inventory, ports or cables.
  devicePositions: defineTable({
    deviceId: v.string(),
    floorId: v.string(),
    position,
    size,
    /** The band of `position.y` a map operation reads it by (ADR 0047). */
    row: v.number(),
    updatedAt: v.number(),
    updatedBy: v.string(),
  })
    .index("by_device", ["deviceId"])
    .index("by_floor", ["floorId"])
    .index("by_floor_row", ["floorId", "row", "position.x"]),

  // Imported devices that wait for a person (ADR 0022): a suggestion when
  // only a hostname matches, a conflict when the match is ambiguous.
  importReviews: defineTable({
    siteId: v.string(),
    integration: integrationKind,
    kind: v.union(v.literal("suggestion"), v.literal("conflict")),
    device: importedDevice,
    candidateIds: v.array(v.string()),
    updatedAt: v.number(),
  }).index("by_site", ["siteId", "integration", "device.externalId"]),

  // One row per MAC address of a device, so a MAC belongs to at most one
  // device of a site and a sighting finds its device in one lookup.
  deviceMacs: defineTable({
    siteId: v.string(),
    mac: v.string(),
    deviceId: v.string(),
  })
    .index("by_site_mac", ["siteId", "mac"])
    .index("by_device", ["deviceId"]),

  // Where the network last saw each MAC address of a site (ADR 0022), apart
  // from the devices so that a cycle rewrites a device only when it comes
  // online or goes offline. A MAC no device carries is an unknown MAC.
  macSightings: defineTable({
    siteId: v.string(),
    mac: v.string(),
    switchId: v.string(),
    portId: v.string(),
    /** The wall socket the port's cabling reaches, if any. */
    socketId: v.optional(v.string()),
    /**
     * Set while the device's place follows another socket than this one, or
     * none yet (ADR 0038): it was seen at several about as recent, or
     * another of its MACs placed it.
     */
    decided: v.optional(v.object({ socketId: v.optional(v.string()) })),
    seenAt: v.number(),
    /** Cycles in a row that read its switch without seeing it. */
    misses: v.number(),
    /**
     * The device whose status the MAC last set, so that one that drops the
     * MAC still has its status settled.
     */
    ownerId: v.optional(v.string()),
  })
    .index("by_site_mac", ["siteId", "mac"])
    // What a port table shows was seen on a switch port or behind a socket.
    .index("by_site_switch_port", ["siteId", "switchId", "portId"])
    .index("by_site_socket", ["siteId", "socketId"]),

  // A collection cycle's writes left to apply, one page per row (ADR 0049):
  // the cycle decides in one transaction, and pages of what it decided wait
  // here until a transaction of their own applies them.
  cycleSettlements: defineTable({
    siteId: v.string(),
    /** The LibreNMS the sightings were read from. */
    baseUrl: v.string(),
    /** When they were seen. */
    at: v.number(),
    /** What decided it: a cycle's read, or the expiry of old reads. */
    from: v.union(v.literal("cycle"), v.literal("expiry")),
    sightings: v.array(sightingWrite),
    ports: v.array(portWrite),
    items: v.array(settleItem),
  }).index("by_site", ["siteId"]),

  // What the network observed of each pc and endpoint, kept 30 days (ADR
  // 0027): where it was first seen and seen again elsewhere, and when it went
  // online or offline. Written only by the collection cycle.
  deviceEvents: defineTable({
    siteId: v.string(),
    deviceId: v.string(),
    /** The device's name when the event was recorded. */
    deviceName: v.string(),
    at: v.number(),
    kind: deviceEventKind,
    /** Where it was seen (`located`). */
    place: v.optional(historyPlace),
    /** When it was last seen (`offline`). */
    lastSeenAt: v.optional(v.number()),
  })
    .index("by_device_at", ["deviceId", "at"])
    .index("by_site_at", ["siteId", "at"])
    .index("by_site_kind_at", ["siteId", "kind", "at"])
    .index("by_at", ["at"]),

  // What the push last sent to each NetBox device, and its failures (ADR
  // 0027). A row whose `retryAt` is set is failing.
  netboxPushes: defineTable({
    siteId: v.string(),
    deviceId: v.string(),
    /** The NetBox device the values went to. */
    netboxId: v.number(),
    sent: v.optional(pushedValues),
    sentAt: v.optional(v.number()),
    /** Refusals in a row. */
    failures: v.number(),
    message: v.optional(v.string()),
    failingSince: v.optional(v.number()),
    retryAt: v.optional(v.number()),
  })
    .index("by_device", ["deviceId"])
    .index("by_site_retry", ["siteId", "retryAt"]),

  // The five daily MAC snapshots of a site (ADR 0027): a slot is claimed by
  // the cycle that reads the network in its window, which then writes where
  // it saw each MAC. A slot no cycle took has no row.
  historySlots: defineTable({
    siteId: v.string(),
    /** The site's calendar day, `YYYY-MM-DD`. */
    day: v.string(),
    /** One of `SNAPSHOT_TIMES`, in the site's time zone. */
    time: v.string(),
    at: v.number(),
    takenAt: v.number(),
    /** Set once every entry is written. */
    entries: v.optional(v.number()),
  })
    .index("by_site_day", ["siteId", "day", "time"])
    .index("by_at", ["at"]),

  historySlotEntries: defineTable({
    slotId: v.id("historySlots"),
    siteId: v.string(),
    slotAt: v.number(),
    mac: v.string(),
    /** The device that carried the MAC then, and its name then. */
    deviceId: v.optional(v.string()),
    deviceName: v.optional(v.string()),
    place: historyPlace,
  })
    .index("by_slot_mac", ["slotId", "mac"])
    .index("by_device_at", ["deviceId", "slotAt"]),

  /** Unknown MACs an Éditeur chose to ignore (ADR 0026). */
  ignoredMacs: defineTable({
    siteId: v.string(),
    mac: v.string(),
    ignoredBy: v.string(),
    /** The name at the time, so the list reads without the auth tables. */
    ignoredByName: v.string(),
    ignoredAt: v.number(),
    /** Where it was last seen when ignored: its sighting goes, this stays. */
    lastSeen: v.optional(
      v.object({
        at: v.number(),
        switchName: v.union(v.string(), v.null()),
        portName: v.union(v.string(), v.null()),
        socketName: v.union(v.string(), v.null()),
      }),
    ),
  }).index("by_site_mac", ["siteId", "mac"]),

  walls: defineTable({
    objectId: v.string(),
    floorId: v.string(),
    start: position,
    end: position,
    color: wallColor,
    geometryKey: v.string(),
    /** The grid row of `start`, which a map operation reads it by (ADR 0047). */
    row: v.number(),
    updatedAt: v.number(),
    updatedBy: v.string(),
  })
    .index("by_object_id", ["objectId"])
    .index("by_floor", ["floorId"])
    .index("by_floor_row", ["floorId", "row", "start.x"]),

  // A device's ports (ADR 0022). Netplan names the ports of a manual device;
  // a source's come with their external id.
  ports: defineTable({
    objectId: v.string(),
    siteId: v.string(),
    deviceId: v.string(),
    name: v.string(),
    kind: portKind,
    order: v.number(),
    rearPortId: v.optional(v.string()),
    status: v.optional(deviceStatus),
    // Whether a device of the site was seen on the port by its switch's last
    // read (ADR 0025).
    seen: v.optional(v.literal(true)),
    source: v.optional(sourceRef),
    // Its device's floor, null while the device is on none (ADR 0048).
    floorId: v.union(v.string(), v.null()),
  })
    .index("by_object_id", ["objectId"])
    .index("by_device", ["deviceId"])
    // The NetBox import reads a site's ports at once, not device by device.
    .index("by_site", ["siteId"])
    .index("by_floor", ["floorId"])
    // A trace crosses a patch panel from a rear port back to its front one.
    .index("by_rear_port", ["rearPortId"]),

  // One cable per port. Each end repeats its device and that device's floor
  // (ADR 0048), so a floor finds its cables without reading its devices.
  cables: defineTable({
    objectId: v.string(),
    siteId: v.string(),
    aDeviceId: v.string(),
    aPortId: v.string(),
    bDeviceId: v.string(),
    bPortId: v.string(),
    aFloorId: v.union(v.string(), v.null()),
    bFloorId: v.union(v.string(), v.null()),
    source: v.optional(sourceRef),
    updatedAt: v.number(),
    updatedBy: v.string(),
  })
    .index("by_object_id", ["objectId"])
    .index("by_a_device", ["aDeviceId"])
    .index("by_b_device", ["bDeviceId"])
    .index("by_a_floor", ["aFloorId"])
    .index("by_b_floor", ["bFloorId"])
    .index("by_a_port", ["aPortId"])
    .index("by_b_port", ["bPortId"])
    .index("by_site_source", [
      "siteId",
      "source.integration",
      "source.externalId",
    ]),

  // Free text labels on a floor, such as a room's name (C4, ADR 0029).
  mapLabels: defineTable({
    objectId: v.string(),
    floorId: v.string(),
    text: v.string(),
    position,
    updatedAt: v.number(),
    updatedBy: v.string(),
  })
    .index("by_object_id", ["objectId"])
    .index("by_floor", ["floorId"]),

  // One calque per floor (ADR 0024); `fileId` is a `floorOverlayFiles` object id.
  floorOverlays: defineTable({
    floorId: v.string(),
    fileId: v.string(),
    imageWidth: v.number(),
    imageHeight: v.number(),
    center: position,
    scale: v.number(),
    rotation: v.number(),
    opacity: v.number(),
    locked: v.boolean(),
    updatedAt: v.number(),
    updatedBy: v.string(),
  })
    .index("by_floor", ["floorId"])
    .index("by_file", ["fileId"]),

  // Checked calque images. `releasedAt` is set while no calque uses the file;
  // a daily job deletes it a week later, so undo can still bring it back.
  floorOverlayFiles: defineTable({
    objectId: v.string(),
    storageId: v.id("_storage"),
    name: v.string(),
    contentType: v.union(v.literal("image/png"), v.literal("image/jpeg")),
    width: v.number(),
    height: v.number(),
    size: v.number(),
    createdAt: v.number(),
    createdBy: v.string(),
    releasedAt: v.optional(v.number()),
  })
    .index("by_object_id", ["objectId"])
    .index("by_released", ["releasedAt"]),

  documentRevisions: defineTable({
    floorId: v.string(),
    revision: v.number(),
    /**
     * The widest and tallest device the floor has held, never shrinking, so
     * a map operation knows how far around a place to look (ADR 0047).
     * Absent until an operation has read the whole floor once.
     */
    deviceExtent: v.optional(
      v.object({ width: v.number(), height: v.number() }),
    ),
    updatedAt: v.number(),
  }).index("by_floor", ["floorId"]),

  clientOperations: defineTable({
    opId: v.string(),
    clientId: v.string(),
    clientSeq: v.number(),
    floorId: v.optional(v.string()),
    kind: v.string(),
    status: v.union(v.literal("applied"), v.literal("rejected")),
    error: v.optional(v.string()),
    appliedRevision: v.optional(v.number()),
    /** Cables an undone deletion could not lay again, said once more on a replay. */
    droppedCables: v.optional(v.number()),
    createdAt: v.number(),
    appliedAt: v.number(),
  })
    .index("by_op_id", ["opId"])
    .index("by_client_seq", ["clientId", "clientSeq"]),

  // When each account last signed in, for the users page (ADR 0021). One
  // row per account, written by the session hook in `auth.ts`.
  signIns: defineTable({
    userId: v.string(),
    at: v.number(),
  }).index("by_user", ["userId"]),

  // One row per open page, keyed by the page's random id (ADR 0021); the
  // name is the signed-in user's. Written only when the page arrives,
  // changes floor or is brought back (ADR 0045). It replaces `presences`,
  // whose rows had no lease and would never expire.
  pagePresences: defineTable({
    clientId: v.string(),
    userId: v.string(),
    displayName: v.string(),
    floorId: v.string(),
    activeAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_client", ["clientId"])
    .index("by_floor", ["floorId"]),

  // When each page's presence ends unless a heartbeat renews it (ADR 0045).
  presenceLeases: defineTable({
    presenceId: v.id("pagePresences"),
    expiresAt: v.number(),
  }).index("by_presence", ["presenceId"]),

  // Sign-in and password-reset attempts per identifier typed (ADR 0036).
  // Purged an hour after their last attempt. It replaces `signInAttempts`
  // (ADR 0031), whose rows a deployment may still hold: a new name keeps
  // them from failing the schema.
  authAttempts: defineTable({
    kind: v.union(v.literal("sign-in"), v.literal("password-reset")),
    identifier: v.string(),
    count: v.number(),
    lastAttemptAt: v.number(),
    nextAllowedAt: v.number(),
  })
    .index("by_kind_and_identifier", ["kind", "identifier"])
    .index("by_last_attempt", ["lastAttemptAt"]),

  // When each Keycloak account's role was last read again (ADR 0036). Kept
  // apart from the account row, which better-auth also writes.
  keycloakRoleChecks: defineTable({
    userId: v.string(),
    at: v.number(),
  }).index("by_user", ["userId"]),

  // Accounts an admin handed to Keycloak, until their first Keycloak sign-in
  // attaches to them (ADR 0036).
  keycloakHandovers: defineTable({
    userId: v.string(),
    at: v.number(),
  }).index("by_user", ["userId"]),

  // A single row: the Keycloak role names that grant Éditeur and Admin
  // (ADR 0004), and whether groups count too (ADR 0036, absent is no).
  // Absent until an admin first saves them.
  authSettings: defineTable({
    keycloakEditorRole: v.union(v.string(), v.null()),
    keycloakAdminRole: v.union(v.string(), v.null()),
    keycloakAcceptGroups: v.optional(v.boolean()),
    updatedAt: v.number(),
  }),
});
