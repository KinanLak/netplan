import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  setSystemTime,
} from "bun:test";
import { randomBytes } from "node:crypto";
import { api, internal } from "./_generated/api";
import {
  createSignedInUser,
  createTestSite,
  testBackend,
} from "./_test/auth.setup";
import { stubFetch } from "./_test/fetch";
import { recordArrival } from "./history";
import { MISSING_NOTE, paced } from "./librenmsCycle";
import type { TestClient } from "./_test/auth.setup";
import { placementOf as placementRow, setPlacement } from "./_test/placement";

const TOKEN = "a-token-for-tests"; // gitleaks:allow
const LIBRENMS = "https://librenms.test";
const STACK = 7;

const macOf = (n: number) => `00:11:22:33:44:${String(n).padStart(2, "0")}`;
const PC = macOf(1);
const PRINTER = macOf(2);
const STRANGER = macOf(3);

/**
 * A LibreNMS polling one device, whose forwarding table a test sets. An
 * entry without `updated_at` was refreshed by the latest discovery; one with
 * `null` has no timestamp at all.
 */
function fakeLibreNMS() {
  const state = {
    fdb: [] as Array<{
      port_id: number | string;
      mac_address: string;
      updated_at?: string | null;
    }>,
    fdbStatus: 200,
    /** A 5xx still starts the discovery, as a proxy timing out would. */
    discoverStatus: 200,
    lastDiscovered: "2026-10-16 06:00:00",
    discoveries: 0,
    /** LibreNMS's `status`: 1 while the device answers its polls. */
    deviceStatus: 1,
    ports: [
      {
        port_id: 101,
        ifIndex: 10101,
        ifName: "Gi1/0/1",
        ifDescr: "GigabitEthernet1/0/1",
        ifType: "ethernetCsmacd",
        ifOperStatus: "up",
      },
      {
        port_id: 102,
        ifIndex: 10102,
        ifName: "Gi1/0/2",
        ifType: "ethernetCsmacd",
        ifOperStatus: "down",
      },
      {
        port_id: "103",
        ifIndex: "10103",
        ifName: "Gi1/0/3",
        ifType: "ethernetCsmacd",
        ifOperStatus: "up",
      },
      { port_id: 100, ifIndex: 1, ifName: "Vl1", ifType: "l3ipvlan" },
    ] as Array<Record<string, unknown>>,
  };
  const handler = (url: string) => {
    const path = new URL(url).pathname;
    if (path === "/api/v0/system") {
      return Response.json({
        status: "ok",
        system: [{ local_ver: "25.10.0" }],
      });
    }
    if (path === `/api/v0/devices/${STACK}`) {
      return Response.json({
        status: "ok",
        devices: [
          {
            device_id: STACK,
            last_discovered: state.lastDiscovered,
            status: state.deviceStatus,
          },
        ],
      });
    }
    if (path === `/api/v0/devices/${STACK}/discover`) {
      if (state.discoverStatus >= 300 && state.discoverStatus < 500) {
        return new Response("", { status: state.discoverStatus });
      }
      state.discoveries += 1;
      state.lastDiscovered = `2026-10-16 07:0${state.discoveries}:00`;
      return state.discoverStatus === 200
        ? Response.json({ status: "ok", result: { status: 0 } })
        : new Response("", { status: state.discoverStatus });
    }
    if (path === `/api/v0/devices/${STACK}/ports`) {
      return Response.json({ status: "ok", ports: state.ports });
    }
    if (path === `/api/v0/devices/${STACK}/fdb`) {
      return state.fdbStatus === 200
        ? Response.json({
            status: "ok",
            ports_fdb: state.fdb.map((entry) => ({
              updated_at: state.lastDiscovered,
              ...entry,
            })),
          })
        : new Response("", { status: state.fdbStatus });
    }
    return new Response("", { status: 404 });
  };
  return { state, handler };
}

let fetchStub: ReturnType<typeof stubFetch>;
let librenms: ReturnType<typeof fakeLibreNMS>;

beforeEach(() => {
  process.env.NETPLAN_SECRET_KEY = randomBytes(32).toString("base64");
  librenms = fakeLibreNMS();
  fetchStub = stubFetch(librenms.handler);
});

afterEach(() => {
  setSystemTime();
  fetchStub.restore();
  delete process.env.NETPLAN_SECRET_KEY;
});

const port = (deviceId: string, n: number, name: string) => ({
  id: `port:${deviceId}:interface:${n}`,
  deviceId,
  name,
  kind: "interface" as const,
  order: n,
});

/**
 * A switch whose first port is cabled to a wall socket, its second free and
 * its third cabled to the core; a pc and a printer; LibreNMS mapped.
 */
async function siteWithLibreNMS({ defaultPorts = false } = {}) {
  const t = testBackend();
  // A session lasts a minute: a test that moves the clock signs in again.
  const signIn = async () =>
    t.withIdentity((await createSignedInUser(t, "admin")).identity);
  const admin = await signIn();
  const siteId = await createTestSite(admin);
  const create = async (
    deviceId: string,
    type: "switch" | "wall-port" | "pc" | "endpoint",
    macs: Array<string>,
    extra: object = {},
  ) =>
    await admin.mutation(api.devices.create, {
      siteId,
      deviceId,
      type,
      identity: { name: deviceId.replace("device:", ""), macs },
      ...extra,
    });
  // Without ports, the switch has the 24 a manual one starts with.
  await create(
    "device:sw",
    "switch",
    [],
    defaultPorts
      ? {}
      : {
          ports: [
            port("device:sw", 1, "GigabitEthernet1/0/1"),
            port("device:sw", 2, "GigabitEthernet1/0/2"),
            port("device:sw", 3, "GigabitEthernet1/0/3"),
          ],
        },
  );
  await create("device:core", "switch", [], {
    ports: [port("device:core", 1, "uplink")],
    cables: [
      {
        id: "cable:uplink",
        a: { deviceId: "device:core", portId: "port:device:core:interface:1" },
        b: { deviceId: "device:sw", portId: "port:device:sw:interface:3" },
      },
    ],
  });
  await create("device:socket", "wall-port", [], {
    cables: [
      {
        id: "cable:desk",
        a: { deviceId: "device:sw", portId: "port:device:sw:interface:1" },
        b: {
          deviceId: "device:socket",
          portId: "port:device:socket:front:1",
        },
      },
    ],
  });
  await create("device:pc", "pc", [PC]);
  await create("device:printer", "endpoint", [PRINTER]);

  await admin.action(api.sources.saveIntegration, {
    siteId,
    kind: "librenms",
    baseUrl: LIBRENMS,
    enabled: true,
    ignoreCertificateErrors: false,
    token: TOKEN,
  });
  await admin.mutation(api.librenms.saveSettings, {
    siteId,
    baseUrl: LIBRENMS,
    settings: {
      switches: [
        { switchId: "device:sw", device: { id: STACK, name: "pile" } },
      ],
    },
  });
  const as = async (role: "reader" | "editor") =>
    t.withIdentity((await createSignedInUser(t, role)).identity);
  return { admin, siteId, signIn, as };
}

const cycle = async (admin: TestClient, siteId: string) => {
  await admin.mutation(api.collection.refresh, { siteId });
  await admin.finishAllScheduledFunctions(() => {});
  const step = (
    await admin.query(api.collection.status, { siteId })
  ).last?.steps.find((one) => one.source === "librenms");
  if (!step) throw new Error("expected a LibreNMS step");
  return step;
};

/** The minute cron, and the cycle it starts when one is due. */
const tick = async (admin: TestClient) => {
  await admin.mutation(internal.collection.startDue, {});
  await admin.finishAllScheduledFunctions(() => {});
};

const metadataOf = async (admin: TestClient, deviceId: string) =>
  await admin.run(
    async (ctx) =>
      (
        await ctx.db
          .query("devices")
          .withIndex("by_object_id", (q) => q.eq("objectId", deviceId))
          .unique()
      )?.metadata,
  );

const statusOf = async (admin: TestClient, deviceId: string) =>
  await admin.run(
    async (ctx) =>
      (
        await ctx.db
          .query("devices")
          .withIndex("by_object_id", (q) => q.eq("objectId", deviceId))
          .unique()
      )?.metadata.status ?? null,
  );

/** What the switch's ports show, by port number. */
const portFacts = async (admin: TestClient) =>
  await admin.run(async (ctx) =>
    (
      await ctx.db
        .query("ports")
        .withIndex("by_device", (q) => q.eq("deviceId", "device:sw"))
        .collect()
    )
      .sort((a, b) => a.order - b.order)
      .map(({ status, seen }) => ({ status, seen })),
  );

const sightings = async (admin: TestClient) =>
  await admin.run(async (ctx) =>
    (await ctx.db.query("macSightings").collect())
      .map(({ mac, portId, socketId, misses }) => ({
        mac,
        portId,
        socketId,
        misses,
      }))
      .sort((a, b) => a.mac.localeCompare(b.mac)),
  );

const uplinkMacs = [10, 11, 12, 13, 14].map((n) => ({
  port_id: 103,
  mac_address: macOf(n).replaceAll(":", ""),
}));

describe("the LibreNMS step", () => {
  it("brings devices online where they are seen, then offline after two cycles without", async () => {
    const { admin, siteId } = await siteWithLibreNMS();
    librenms.state.fdb = [
      { port_id: 101, mac_address: PC.replaceAll(":", "") },
      { port_id: 101, mac_address: STRANGER.replaceAll(":", "") },
      { port_id: "102", mac_address: PRINTER.toUpperCase() },
      ...uplinkMacs,
    ];
    expect(await cycle(admin, siteId)).toEqual({
      source: "librenms",
      ok: true,
      message: expect.stringContaining(
        "1 switch lu, 3 MAC vues (2 passés en ligne, 1 inconnue).",
      ),
      switches: [{ name: "pile", ok: true, notes: [] }],
    });
    expect(librenms.state.discoveries).toBe(1);
    expect(await statusOf(admin, "device:pc")).toBe("up");
    expect(await statusOf(admin, "device:printer")).toBe("up");
    expect(await sightings(admin)).toEqual([
      {
        mac: PC,
        portId: "port:device:sw:interface:1",
        socketId: "device:socket",
        misses: 0,
      },
      {
        mac: PRINTER,
        portId: "port:device:sw:interface:2",
        socketId: undefined,
        misses: 0,
      },
      {
        mac: STRANGER,
        portId: "port:device:sw:interface:1",
        socketId: "device:socket",
        misses: 0,
      },
    ]);

    // One cycle without the pc keeps it online; the second takes it offline
    // and forgets the stranger. LibreNMS rediscovers at most every 5 minutes,
    // and keeps the pc's entry from a discovery long past.
    librenms.state.fdb = [
      { port_id: 102, mac_address: PRINTER },
      { port_id: 101, mac_address: PC, updated_at: "2026-10-16 05:00:00" },
    ];
    expect((await cycle(admin, siteId)).message).toContain("1 MAC vue.");
    expect(await statusOf(admin, "device:pc")).toBe("up");
    expect((await cycle(admin, siteId)).message).toContain(
      "1 MAC vue (1 passé hors ligne).",
    );
    expect(librenms.state.discoveries).toBe(1);
    expect(await statusOf(admin, "device:pc")).toBe("down");
    expect(
      (await sightings(admin)).map(({ mac, misses }) => [mac, misses]),
    ).toEqual([
      [PC, 2],
      [PRINTER, 0],
    ]);

    // A switch LibreNMS cannot read takes nobody offline.
    librenms.state.fdbStatus = 403;
    const failed = await cycle(admin, siteId);
    expect(failed.ok).toBe(false);
    // The step counts; each switch says its own trouble.
    expect(failed.message).toBe("0 switch lu sur 1, 0 MAC vue.");
    expect(failed.switches).toEqual([
      { name: "pile", ok: false, notes: ["LibreNMS refuse ce jeton (403)."] },
    ]);
    expect(await statusOf(admin, "device:printer")).toBe("up");

    // Without LibreNMS nothing would keep the statuses true.
    await admin.mutation(api.integrations.remove, { siteId, kind: "librenms" });
    expect(await statusOf(admin, "device:printer")).toBeNull();
    expect(await statusOf(admin, "device:pc")).toBeNull();
    expect(await sightings(admin)).toEqual([]);
  });

  it("records where devices were seen and when they came online or went offline", async () => {
    const { admin, siteId } = await siteWithLibreNMS();
    const buildingId = await admin.mutation(api.buildings.create, {
      siteId,
      objectId: "building:history",
      name: "Bâtiment",
    });
    const floorId = await admin.mutation(api.floors.create, {
      objectId: "floor:history",
      buildingId,
      name: "RDC",
    });
    await admin.run(async (ctx) => {
      await setPlacement(ctx, "device:socket", {
        floorId,
        position: { x: 400, y: 400 },
        size: { width: 40, height: 40 },
      });
    });
    const history = async (deviceId: string) =>
      (
        await admin.query(api.history.forDevice, {
          deviceId,
          paginationOpts: { numItems: 20, cursor: null },
        })
      ).page.toReversed();
    const atSocket = {
      switchId: "device:sw",
      switchName: "sw",
      portId: "port:device:sw:interface:1",
      portName: "GigabitEthernet1/0/1",
      socketId: "device:socket",
      socketName: "socket",
      floorId,
      floorName: "RDC",
      buildingName: "Bâtiment",
    };
    const onFreePort = {
      switchId: "device:sw",
      switchName: "sw",
      portId: "port:device:sw:interface:2",
      portName: "GigabitEthernet1/0/2",
    };

    librenms.state.fdb = [
      { port_id: 101, mac_address: PC },
      { port_id: 102, mac_address: PRINTER },
      { port_id: 101, mac_address: STRANGER },
    ];
    await cycle(admin, siteId);
    // Seen again where it was: nothing new.
    await cycle(admin, siteId);
    expect(await history("device:pc")).toEqual([
      expect.objectContaining({ kind: "located", place: atSocket }),
      expect.objectContaining({ kind: "online", deviceName: "pc" }),
    ]);
    expect(await history("device:printer")).toEqual([
      expect.objectContaining({ kind: "located", place: onFreePort }),
      expect.objectContaining({ kind: "online" }),
    ]);

    // A device made from a MAC already seen starts its history where it is.
    await admin.mutation(api.unknownMacs.createDevice, {
      type: "endpoint",
      siteId,
      mac: STRANGER,
      deviceId: "device:stranger",
      name: "Imprimante",
    });
    await cycle(admin, siteId);
    expect(await history("device:stranger")).toEqual([
      expect.objectContaining({ kind: "located", place: atSocket }),
      expect.objectContaining({ kind: "online", deviceName: "Imprimante" }),
    ]);
    // Deleted from the map and brought back by undo: it did not move.
    const stranger = await admin.run(
      async (ctx) =>
        await ctx.db
          .query("devices")
          .withIndex("by_object_id", (q) => q.eq("objectId", "device:stranger"))
          .unique(),
    );
    const strangerAt = await admin.run(
      async (ctx) => await placementRow(ctx, "device:stranger"),
    );
    if (!stranger || !strangerAt) {
      throw new Error("device:stranger is not placed");
    }
    const meta = (clientSeq: number) => ({
      opId: `op:undo:${clientSeq}`,
      clientId: "client:undo",
      clientSeq,
      createdAt: Date.now(),
    });
    await admin.mutation(api.mapOperations.apply, {
      operation: {
        kind: "device.delete",
        meta: meta(1),
        deviceId: "device:stranger",
      },
    });
    await admin.mutation(api.mapOperations.apply, {
      operation: {
        kind: "device.create",
        meta: meta(2),
        device: {
          id: "device:stranger",
          floorId: strangerAt.floorId,
          type: stranger.type,
          name: stranger.name,
          position: strangerAt.position,
          size: strangerAt.size,
          macs: stranger.macs,
          metadata: stranger.metadata,
        },
      },
    });
    expect(await history("device:stranger")).toHaveLength(2);

    // Seen on another port, then not at all for two cycles.
    librenms.state.fdb = [
      { port_id: 102, mac_address: PC },
      { port_id: 102, mac_address: PRINTER },
    ];
    await cycle(admin, siteId);
    librenms.state.fdb = [{ port_id: 102, mac_address: PRINTER }];
    await cycle(admin, siteId);
    await cycle(admin, siteId);
    const events = await history("device:pc");
    expect(events.map(({ kind }) => kind)).toEqual([
      "located",
      "online",
      "located",
      "offline",
    ]);
    expect(events[2]?.place).toEqual(onFreePort);
    expect(events[3]?.lastSeenAt).toBe(events[2]?.at);

    // The site's history holds both devices, a kind at a time if asked.
    const located = await admin.query(api.history.forSite, {
      siteId,
      kind: "located",
      paginationOpts: { numItems: 20, cursor: null },
    });
    expect(located.page.map(({ deviceId }) => deviceId)).toEqual([
      "device:pc",
      "device:stranger",
      "device:printer",
      "device:pc",
    ]);

    // Seen through two MACs on both ports: placed beside the socket, so
    // located there as on the map; then only the other, then back: the way
    // back is a move.
    await admin.mutation(api.devices.updateIdentity, {
      deviceId: "device:printer",
      edit: { macs: [PRINTER, macOf(4)] },
    });
    librenms.state.fdb = [
      { port_id: 102, mac_address: PRINTER },
      { port_id: 101, mac_address: macOf(4) },
    ];
    await cycle(admin, siteId);
    librenms.state.fdb = [{ port_id: 101, mac_address: macOf(4) }];
    await cycle(admin, siteId);
    librenms.state.fdb = [{ port_id: 102, mac_address: PRINTER }];
    await cycle(admin, siteId);
    expect(
      (await history("device:printer"))
        .filter(({ kind }) => kind === "located")
        .map(({ place }) => place),
    ).toEqual([onFreePort, atSocket, onFreePort]);
  });

  it("takes each daily snapshot from the first cycle in its window", async () => {
    // 14:03 in Paris: inside the 14:00 slot's window. Set before the site,
    // since a transaction's clock never goes back.
    setSystemTime(new Date("2026-10-16T12:03:00Z"));
    const { siteId, signIn } = await siteWithLibreNMS();
    let admin = await signIn();
    // More MACs than one snapshot page writes, behind the socket's port.
    const strangers = Array.from({ length: 600 }, (_, n) => ({
      port_id: 101,
      mac_address: `02:00:00:00:${[n >> 8, n & 255]
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join(":")}`,
    }));
    librenms.state.fdb = [
      { port_id: 101, mac_address: PC },
      { port_id: 102, mac_address: PRINTER },
      ...strangers,
    ];
    await cycle(admin, siteId);
    setSystemTime(new Date("2026-10-16T12:08:00Z"));
    admin = await signIn();
    librenms.state.fdb = [{ port_id: 102, mac_address: PC }];
    await cycle(admin, siteId);

    const taken = {
      day: "2026-10-16",
      time: "14:00",
      at: Date.parse("2026-10-16T12:00:00Z"),
      takenAt: expect.toBeJustAfter(Date.parse("2026-10-16T12:03:00Z")),
      entries: 602,
    };
    expect(
      await admin.query(api.history.slotsForDay, { siteId, day: "2026-10-16" }),
    ).toEqual([taken]);
    const entries = await admin.query(api.history.slotEntries, {
      siteId,
      day: "2026-10-16",
      time: "14:00",
      paginationOpts: { numItems: 1_000, cursor: null },
    });
    expect(entries.page).toHaveLength(602);
    // The 14:00 snapshot keeps where the first cycle saw it.
    expect(
      await admin.query(api.history.snapshotsForDevice, {
        deviceId: "device:pc",
        paginationOpts: { numItems: 10, cursor: null },
      }),
    ).toMatchObject({
      page: [
        {
          slotAt: taken.at,
          mac: PC,
          deviceId: "device:pc",
          deviceName: "pc",
          place: { portName: "GigabitEthernet1/0/1", socketName: "socket" },
        },
      ],
    });

    // A capture that stopped before its end reads as no snapshot, for the
    // device too.
    await admin.run(async (ctx) => {
      const slot = await ctx.db.query("historySlots").first();
      if (slot) await ctx.db.patch(slot._id, { entries: undefined });
    });
    expect(
      (
        await admin.query(api.history.snapshotsForDevice, {
          deviceId: "device:pc",
          paginationOpts: { numItems: 10, cursor: null },
        })
      ).page,
    ).toEqual([]);

    // Outside every window, no slot is taken.
    setSystemTime(new Date("2026-10-16T12:30:00Z"));
    admin = await signIn();
    await cycle(admin, siteId);
    expect(
      await admin.query(api.history.slotsForDay, { siteId, day: "2026-10-16" }),
    ).toHaveLength(1);
  });

  it("gives a switch the status LibreNMS has for it", async () => {
    const { admin, siteId } = await siteWithLibreNMS();
    expect(await statusOf(admin, "device:sw")).toBeNull();
    await cycle(admin, siteId);
    expect(await statusOf(admin, "device:sw")).toBe("up");
    librenms.state.deviceStatus = 0;
    await cycle(admin, siteId);
    expect(await statusOf(admin, "device:sw")).toBe("down");
    // The core is not polled, so nothing says how it is.
    expect(await statusOf(admin, "device:core")).toBeNull();
  });

  it("shows each port's link, and where a device of the site is seen", async () => {
    const { admin, siteId } = await siteWithLibreNMS();
    librenms.state.fdb = [
      { port_id: 101, mac_address: PC },
      // Nobody carries the stranger's MAC: the port only shows its link.
      { port_id: 102, mac_address: STRANGER },
    ];
    await cycle(admin, siteId);
    expect(await portFacts(admin)).toEqual([
      { status: "up", seen: true },
      { status: "down", seen: undefined },
      { status: "up", seen: undefined },
    ]);

    // A MAC on two edge ports shows a device behind both; one passing
    // through to the core shows none behind the uplink.
    librenms.state.fdb = [
      { port_id: 101, mac_address: PC },
      { port_id: 102, mac_address: PC },
      { port_id: 103, mac_address: PRINTER },
    ];
    await cycle(admin, siteId);
    expect((await portFacts(admin)).map(({ seen }) => seen)).toEqual([
      true,
      true,
      undefined,
    ]);

    librenms.state.fdb = [];
    await cycle(admin, siteId);
    expect((await portFacts(admin))[0]).toEqual({
      status: "up",
      seen: undefined,
    });

    await admin.mutation(api.integrations.remove, { siteId, kind: "librenms" });
    expect(await portFacts(admin)).toEqual(
      Array.from({ length: 3 }, () => ({
        status: undefined,
        seen: undefined,
      })),
    );
  });

  it("offers a manual switch LibreNMS's port names, which an éditeur adopts keeping ids and cables", async () => {
    const { admin, siteId, as } = await siteWithLibreNMS({
      defaultPorts: true,
    });
    const ports = async () =>
      await admin.run(async (ctx) =>
        (
          await ctx.db
            .query("ports")
            .withIndex("by_device", (q) => q.eq("deviceId", "device:sw"))
            .collect()
        )
          .sort((a, b) => a.order - b.order)
          .map(({ objectId, name }) => [objectId.split(":").at(-1), name]),
      );
    const cables = async () =>
      await admin.run(async (ctx) =>
        (await ctx.db.query("cables").collect())
          .map(({ objectId }) => objectId)
          .sort(),
      );
    expect(await ports()).toHaveLength(24);
    librenms.state.fdb = [{ port_id: 101, mac_address: PC }];

    // The cycle renames nothing: default names match none of LibreNMS's.
    await cycle(admin, siteId);
    expect(await ports()).toHaveLength(24);
    expect((await ports())[0]).toEqual(["1", "1"]);
    expect(await statusOf(admin, "device:pc")).toBeNull();

    // An éditeur is offered the three Ethernet names; a lecteur is not.
    const editor = await as("editor");
    const offer = { deviceId: "device:sw" };
    expect(await editor.query(api.librenms.portNameOffer, offer)).toEqual({
      count: 3,
    });
    const reader = await as("reader");
    await expect(
      reader.query(api.librenms.portNameOffer, offer),
    ).rejects.toThrow();
    await expect(
      reader.mutation(api.librenms.adoptPortNames, offer),
    ).rejects.toThrow();

    // The VLAN interface is not a port; the 21 uncabled ports LibreNMS does
    // not have go.
    expect(await editor.mutation(api.librenms.adoptPortNames, offer)).toBe(3);
    expect(await ports()).toEqual([
      ["1", "Gi1/0/1"],
      ["2", "Gi1/0/2"],
      ["3", "Gi1/0/3"],
    ]);
    expect(await cables()).toEqual(["cable:desk", "cable:uplink"]);
    expect(await editor.query(api.librenms.portNameOffer, offer)).toBeNull();
    await expect(
      editor.mutation(api.librenms.adoptPortNames, offer),
    ).rejects.toThrow("ne propose plus");

    // The next read matches the names.
    await cycle(admin, siteId);
    expect(await portFacts(admin)).toEqual([
      { status: "up", seen: true },
      { status: "down", seen: undefined },
      { status: "up", seen: undefined },
    ]);
    expect(await statusOf(admin, "device:pc")).toBe("up");

    // Once named, the ports keep their names.
    librenms.state.ports = librenms.state.ports.map((one) => ({
      ...one,
      ifName: `Te${String(one.ifName)}`,
    }));
    await cycle(admin, siteId);
    expect((await ports()).map(([, name]) => name)).toEqual([
      "Gi1/0/1",
      "Gi1/0/2",
      "Gi1/0/3",
    ]);
  });

  it("keeps a switch's default names when LibreNMS has no Ethernet port for it", async () => {
    const { admin, siteId } = await siteWithLibreNMS({ defaultPorts: true });
    librenms.state.ports = librenms.state.ports.map((one) => ({
      ...one,
      ifType: "propVirtual",
    }));
    await cycle(admin, siteId);
    const names = await admin.run(async (ctx) =>
      (
        await ctx.db
          .query("ports")
          .withIndex("by_device", (q) => q.eq("deviceId", "device:sw"))
          .collect()
      ).map(({ name }) => name),
    );
    expect(names).toHaveLength(24);
  });

  it("says when a switch and the devices on it were last heard from, once its read is old, until it is read again", async () => {
    setSystemTime(new Date("2026-10-16T08:00:00Z"));
    const { admin, siteId, signIn } = await siteWithLibreNMS();
    librenms.state.fdb = [{ port_id: 101, mac_address: PC }];
    await cycle(admin, siteId);
    expect(await statusOf(admin, "device:pc")).toBe("up");
    expect(await statusOf(admin, "device:sw")).toBe("up");

    // A switch no longer polled is not read, so the pc counts no miss.
    await admin.mutation(api.librenms.saveSettings, {
      siteId,
      baseUrl: LIBRENMS,
      settings: { switches: [{ switchId: "device:sw", device: null }] },
    });
    const calls = fetchStub.calls.length;
    expect((await cycle(admin, siteId)).message).toContain(
      "Aucun switch associé.",
    );
    await cycle(admin, siteId);
    expect(await statusOf(admin, "device:pc")).toBe("up");
    // Only the connection checks.
    expect(
      fetchStub.calls
        .slice(calls)
        .every(([url]) => String(url).includes("/api/v0/system")),
    ).toBe(true);

    // Two of the site's intervals and the lease, 25 minutes by default,
    // vouch for the read, day and night; the minute cron removes what rests
    // on it afterwards.
    setSystemTime(new Date("2026-10-16T08:25:00Z"));
    await tick(admin);
    expect(await statusOf(admin, "device:pc")).toBe("up");
    setSystemTime(new Date("2026-10-16T08:26:00Z"));
    await tick(admin);
    // Seen at the first cycle's read, at 08:00: no news since.
    const eight = Date.parse("2026-10-16T08:00:00Z");
    expect(await metadataOf(admin, "device:pc")).toMatchObject({
      status: "stale",
      lastSeenAt: expect.toBeJustAfter(eight),
    });
    expect(await metadataOf(admin, "device:sw")).toMatchObject({
      status: "stale",
      lastSeenAt: expect.toBeJustAfter(eight),
    });
    // Deleted and brought back, the switch keeps its last news: its expired
    // read is never revisited.
    const restorer = await signIn();
    const removed = await restorer.mutation(api.devices.remove, {
      deviceId: "device:sw",
    });
    if (!removed) throw new Error("expected the switch to be removed");
    await restorer.mutation(api.devices.create, {
      siteId,
      deviceId: "device:sw",
      ...removed,
    });
    expect(await metadataOf(admin, "device:sw")).toMatchObject({
      status: "stale",
      lastSeenAt: expect.toBeJustAfter(eight),
    });
    expect((await portFacts(admin))[0]).toEqual({
      status: undefined,
      seen: undefined,
    });

    // A cycle that reads no switch brings nothing back; one that reads it
    // does.
    const later = await signIn();
    await cycle(later, siteId);
    expect(await statusOf(later, "device:pc")).toBe("stale");
    await later.mutation(api.librenms.saveSettings, {
      siteId,
      baseUrl: LIBRENMS,
      settings: {
        switches: [
          { switchId: "device:sw", device: { id: STACK, name: "pile" } },
        ],
      },
    });
    await cycle(later, siteId);
    expect(await statusOf(later, "device:pc")).toBe("up");
    expect(await statusOf(later, "device:sw")).toBe("up");
    // A switch removed while stale does not come back stale once LibreNMS
    // is forgotten: its reads went with it.
    const last = await signIn();
    const again = await last.mutation(api.devices.remove, {
      deviceId: "device:sw",
    });
    if (!again) throw new Error("expected the switch to be removed");
    await last.mutation(api.integrations.remove, {
      siteId,
      kind: "librenms",
    });
    await last.mutation(api.devices.create, {
      siteId,
      deviceId: "device:sw",
      ...again,
      metadata: { status: "stale", lastSeenAt: eight },
    });
    expect((await metadataOf(admin, "device:sw"))?.status).toBeUndefined();
  });

  it("starts the history of a device made from a MAC seen before its read expired", async () => {
    setSystemTime(new Date("2026-10-16T08:00:00Z"));
    const { admin, siteId, signIn } = await siteWithLibreNMS();
    librenms.state.fdb = [{ port_id: 101, mac_address: STRANGER }];
    await cycle(admin, siteId);
    // LibreNMS refuses the reads that follow, until the first one expires.
    librenms.state.fdbStatus = 403;
    setSystemTime(new Date("2026-10-16T10:16:00Z"));
    const later = await signIn();
    await tick(later);
    await later.mutation(api.unknownMacs.createDevice, {
      type: "endpoint",
      siteId,
      mac: STRANGER,
      deviceId: "device:stranger",
      name: "Inconnu",
    });
    const history = async () =>
      (
        await later.query(api.history.forDevice, {
          deviceId: "device:stranger",
          paginationOpts: { numItems: 20, cursor: null },
        })
      ).page.toReversed();
    // No read vouches for a status, but the network did see it there.
    expect(await statusOf(later, "device:stranger")).toBe("stale");
    expect(await history()).toEqual([
      expect.objectContaining({
        kind: "located",
        at: expect.toBeJustAfter(Date.parse("2026-10-16T08:00:00Z")),
        place: expect.objectContaining({ portName: "GigabitEthernet1/0/1" }),
      }),
    ]);

    // Read again on the same port: it did not move, it came online.
    librenms.state.fdbStatus = 200;
    await cycle(later, siteId);
    expect((await history()).map(({ kind }) => kind)).toEqual([
      "located",
      "online",
    ]);
  });

  it("keeps only when a failing LibreNMS last vouched for a status", async () => {
    setSystemTime(new Date("2026-10-16T08:00:00Z"));
    const { admin, siteId, signIn } = await siteWithLibreNMS();
    librenms.state.fdb = [{ port_id: 101, mac_address: PC }];
    await cycle(admin, siteId);
    librenms.state.fdbStatus = 403;
    setSystemTime(new Date("2026-10-16T08:10:00Z"));
    expect((await cycle(await signIn(), siteId)).ok).toBe(false);
    expect(await statusOf(admin, "device:pc")).toBe("up");
    setSystemTime(new Date("2026-10-16T10:16:00Z"));
    await tick(admin);
    expect(await statusOf(admin, "device:pc")).toBe("stale");
    expect(await statusOf(admin, "device:sw")).toBe("stale");
  });

  it("lets the statuses of an archived site expire", async () => {
    setSystemTime(new Date("2026-10-16T08:00:00Z"));
    const { admin, siteId, signIn } = await siteWithLibreNMS();
    librenms.state.fdb = [{ port_id: 101, mac_address: PC }];
    await cycle(admin, siteId);
    expect(await statusOf(admin, "device:pc")).toBe("up");
    await admin.mutation(api.sites.setArchived, { siteId, archived: true });
    setSystemTime(new Date("2026-10-16T10:16:00Z"));
    await tick(await signIn());
    expect(await statusOf(admin, "device:pc")).toBe("stale");
  });

  it("brings a device back with the status its read still vouches for", async () => {
    setSystemTime(new Date("2026-10-16T08:00:00Z"));
    const { admin, siteId, signIn } = await siteWithLibreNMS();
    librenms.state.fdb = [
      { port_id: 101, mac_address: PC },
      { port_id: 101, mac_address: PRINTER },
      { port_id: 101, mac_address: STRANGER },
    ];
    await cycle(admin, siteId);
    const removed = async (client: TestClient, deviceId: string) => {
      const payload = await client.mutation(api.devices.remove, { deviceId });
      if (!payload) throw new Error(`expected ${deviceId} to be removed`);
      return payload;
    };

    // An "Annuler" right away: the read still vouches for it.
    const printer = await removed(admin, "device:printer");
    expect(printer.metadata).toEqual({ status: "up" });
    await admin.mutation(api.devices.create, {
      siteId,
      deviceId: "device:printer",
      ...printer,
    });
    expect(await statusOf(admin, "device:printer")).toBe("up");

    const pc = await removed(admin, "device:pc");
    const late = await removed(admin, "device:printer");
    await admin.mutation(api.librenms.saveSettings, {
      siteId,
      baseUrl: LIBRENMS,
      settings: { switches: [{ switchId: "device:sw", device: null }] },
    });
    const sw = await removed(admin, "device:sw");
    expect(sw.ports[0]).toMatchObject({ status: "up", seen: true });
    setSystemTime(new Date("2026-10-16T10:16:00Z"));
    const later = await signIn();
    await tick(later);
    await later.mutation(api.devices.create, {
      siteId,
      deviceId: "device:sw",
      ...sw,
    });
    expect(await statusOf(later, "device:sw")).toBeNull();
    expect(await portFacts(later)).toEqual(
      Array.from({ length: 3 }, () => ({
        status: undefined,
        seen: undefined,
      })),
    );

    // The cycle no longer looks at the expired read, so nothing would
    // remove a status brought back from before.
    await later.mutation(api.devices.create, {
      siteId,
      deviceId: "device:printer",
      ...late,
    });
    expect(await statusOf(later, "device:printer")).toBe("stale");
    const buildingId = await later.mutation(api.buildings.create, {
      siteId,
      objectId: "building:back",
      name: "Bâtiment",
    });
    const floorId = await later.mutation(api.floors.create, {
      objectId: "floor:back",
      buildingId,
      name: "RDC",
    });
    const restored = await later.mutation(api.mapOperations.apply, {
      operation: {
        kind: "device.create",
        meta: {
          opId: "op:back",
          clientId: "client:back",
          clientSeq: 1,
          createdAt: Date.now(),
        },
        device: {
          id: "device:pc",
          floorId,
          type: "pc",
          name: "pc",
          position: { x: 0, y: 0 },
          size: { width: 80, height: 80 },
          macs: pc.identity.macs,
          metadata: pc.metadata,
        },
      },
    });
    expect(restored.status).toBe("applied");
    expect(await statusOf(later, "device:pc")).toBe("stale");
    await later.mutation(api.unknownMacs.createDevice, {
      type: "endpoint",
      siteId,
      mac: STRANGER,
      deviceId: "device:stranger",
      name: "Inconnu",
    });
    expect(await statusOf(later, "device:stranger")).toBe("stale");
    // Nor does a status nothing saw.
    await later.mutation(api.devices.create, {
      siteId,
      deviceId: "device:ghost",
      type: "pc",
      identity: { name: "ghost", macs: [macOf(9)] },
      metadata: { status: "up" },
    });
    expect(await statusOf(later, "device:ghost")).toBeNull();
  });

  it("says when a device made from a sighted MAC was last seen, once its read expires", async () => {
    setSystemTime(new Date("2026-10-16T08:00:00Z"));
    const { admin, siteId, signIn } = await siteWithLibreNMS();
    librenms.state.fdb = [{ port_id: 101, mac_address: STRANGER }];
    await cycle(admin, siteId);
    const site = await admin.query(api.sites.getSettings, { siteId });
    if (!site) throw new Error("expected the site");
    await admin.mutation(api.sites.update, {
      siteId,
      name: site.name,
      timezone: site.timezone,
      intervalMinutes: site.intervalMinutes,
      automaticRefresh: false,
      manualRefresh: true,
    });
    // Through the inventory form, so no cycle records it as the MAC's owner.
    await admin.mutation(api.devices.create, {
      siteId,
      deviceId: "device:stranger",
      type: "endpoint",
      identity: { name: "stranger", macs: [STRANGER] },
    });
    expect(await statusOf(admin, "device:stranger")).toBe("up");
    setSystemTime(new Date("2026-10-16T10:16:00Z"));
    const later = await signIn();
    await tick(later);
    expect(await statusOf(later, "device:stranger")).toBe("stale");
  });

  it("forgets the sightings with the site", async () => {
    const { admin, siteId } = await siteWithLibreNMS();
    librenms.state.fdb = [{ port_id: 101, mac_address: STRANGER }];
    await cycle(admin, siteId);
    expect(await sightings(admin)).toHaveLength(1);
    await admin.mutation(api.unknownMacs.ignore, { siteId, macs: [STRANGER] });
    await admin.mutation(api.sites.remove, { siteId });
    expect(await sightings(admin)).toEqual([]);
    expect(
      await admin.run(
        async (ctx) => await ctx.db.query("ignoredMacs").collect(),
      ),
    ).toEqual([]);
  });

  it("settles a device that dropped its MAC, and forgets one deleted", async () => {
    const { admin, siteId } = await siteWithLibreNMS();
    librenms.state.fdb = [
      { port_id: 101, mac_address: PC },
      { port_id: 102, mac_address: PRINTER },
    ];
    await cycle(admin, siteId);
    expect(await statusOf(admin, "device:pc")).toBe("up");

    // Its new MAC was never seen: the network says nothing of this pc.
    await admin.mutation(api.devices.updateIdentity, {
      deviceId: "device:pc",
      edit: { macs: [macOf(9)] },
    });
    expect((await cycle(admin, siteId)).message).toContain(
      "2 MAC vues (1 inconnue).",
    );
    expect(await statusOf(admin, "device:pc")).toBeNull();

    // Once offline, a deleted device's MAC is an unknown one to forget.
    librenms.state.fdb = [];
    await cycle(admin, siteId);
    await cycle(admin, siteId);
    expect(await statusOf(admin, "device:printer")).toBe("down");
    await admin.mutation(api.devices.remove, { deviceId: "device:printer" });
    await cycle(admin, siteId);
    expect(await sightings(admin)).toEqual([]);
  });

  it("says a device LibreNMS no longer has needs its mapping reviewed", async () => {
    const { admin, siteId } = await siteWithLibreNMS();
    librenms.state.fdbStatus = 404;
    const step = await cycle(admin, siteId);
    expect(step.switches).toEqual([
      { name: "pile", ok: false, notes: [MISSING_NOTE], missing: true },
    ]);
  });

  it("asks once for a discovery, quiet when LibreNMS is busy, noted when the token may not", async () => {
    const { admin, siteId } = await siteWithLibreNMS();
    librenms.state.fdb = [{ port_id: 101, mac_address: PC }];
    librenms.state.discoverStatus = 503;
    const busy = await cycle(admin, siteId);
    expect(
      fetchStub.calls.filter(([url]) => String(url).endsWith("/discover")),
    ).toHaveLength(1);
    // Infrastructure noise the next cycle gets past: no failure, no note.
    expect(busy.ok).toBe(true);
    expect(busy.switches).toEqual([{ name: "pile", ok: true, notes: [] }]);
    expect(await statusOf(admin, "device:pc")).toBe("up");
    expect(
      (await admin.query(api.collection.freshness, { siteId }))?.switches,
    ).toEqual({ read: 1, noted: 0 });

    // Five minutes later.
    await admin.run(async (ctx) => {
      const row = await ctx.db.query("siteCycles").first();
      if (row) await ctx.db.patch(row._id, { librenmsDiscoveryAt: 0 });
    });
    librenms.state.discoverStatus = 403;
    // A refusal lasts until an admin acts, so it is noted; the tables are
    // still read, so the collection does not fail.
    const refused = await cycle(admin, siteId);
    expect(refused.ok).toBe(true);
    expect(refused.switches?.[0]).toMatchObject({
      ok: true,
      notes: ["Découverte refusée (403)."],
    });
    expect(librenms.state.discoveries).toBe(1);

    // A LibreNMS that asks to slow down started nothing either: quiet, but
    // the table it did not refresh says so.
    await admin.run(async (ctx) => {
      const row = await ctx.db.query("siteCycles").first();
      if (row) await ctx.db.patch(row._id, { librenmsDiscoveryAt: 0 });
    });
    librenms.state.discoverStatus = 429;
    const throttled = await cycle(admin, siteId);
    expect(throttled.ok).toBe(true);
    expect(throttled.switches).toEqual([
      { name: "pile", ok: true, notes: [], macTable: "stale" },
    ]);
    // A read too soon to rediscover still says so; a finished discovery
    // clears it.
    expect((await cycle(admin, siteId)).switches?.[0]?.macTable).toBe("stale");
    await admin.run(async (ctx) => {
      const row = await ctx.db.query("siteCycles").first();
      if (row) await ctx.db.patch(row._id, { librenmsDiscoveryAt: 0 });
    });
    librenms.state.discoverStatus = 200;
    expect(
      (await cycle(admin, siteId)).switches?.[0]?.macTable,
    ).toBeUndefined();
  });

  it("sees nothing in a table a discovery did not refresh", async () => {
    const { admin, siteId } = await siteWithLibreNMS();
    librenms.state.fdb = [
      { port_id: 101, mac_address: PC, updated_at: "2026-10-16 06:00:00" },
    ];
    const discoverAgain = async () =>
      await admin.run(async (ctx) => {
        const row = await ctx.db.query("siteCycles").first();
        if (row) await ctx.db.patch(row._id, { librenmsDiscoveryAt: 0 });
      });
    // A first read compares with the table as it was before its discovery.
    // It says so quietly: no remark, nothing for the freshness card to count.
    expect((await cycle(admin, siteId)).switches?.[0]).toEqual({
      name: "pile",
      ok: true,
      notes: [],
      macTable: "stale",
    });
    expect(
      (await admin.query(api.collection.freshness, { siteId }))?.switches,
    ).toEqual({ read: 1, noted: 0 });
    expect(await statusOf(admin, "device:pc")).toBeNull();

    librenms.state.fdb = [
      { port_id: 101, mac_address: PC, updated_at: "2026-10-16 07:00:00" },
    ];
    await discoverAgain();
    await cycle(admin, siteId);
    expect(await statusOf(admin, "device:pc")).toBe("up");

    await discoverAgain();
    expect((await cycle(admin, siteId)).switches?.[0]?.macTable).toBe("stale");
    expect(await statusOf(admin, "device:pc")).toBe("up");
    // The next cycle, too soon to rediscover, still trusts none of them.
    expect((await cycle(admin, siteId)).message).toContain(
      "0 MAC vue (1 passé hors ligne).",
    );
    expect(librenms.state.discoveries).toBe(3);
    expect(await statusOf(admin, "device:pc")).toBe("down");
  });

  it("counts a table without timestamps whole, and says so quietly", async () => {
    const { admin, siteId } = await siteWithLibreNMS();
    librenms.state.fdb = [{ port_id: 101, mac_address: PC, updated_at: null }];
    expect((await cycle(admin, siteId)).switches?.[0]).toEqual({
      name: "pile",
      ok: true,
      notes: [],
      macTable: "undated",
    });
    expect(await statusOf(admin, "device:pc")).toBe("up");
    expect(
      (await admin.query(api.collection.freshness, { siteId }))?.switches,
    ).toEqual({ read: 1, noted: 0 });
  });

  it("places a device next to the socket it is seen at, and keeps where a person put it", async () => {
    const { admin, siteId } = await siteWithLibreNMS();
    const buildingId = await admin.mutation(api.buildings.create, {
      siteId,
      objectId: "building:cycle",
      name: "Bâtiment",
    });
    const floorId = await admin.mutation(api.floors.create, {
      objectId: "floor:cycle",
      buildingId,
      name: "RDC",
    });
    await admin.mutation(api.devices.create, {
      siteId,
      deviceId: "device:socket-2",
      type: "wall-port",
      identity: { name: "socket-2", macs: [] },
      cables: [
        {
          id: "cable:desk-2",
          a: { deviceId: "device:sw", portId: "port:device:sw:interface:2" },
          b: {
            deviceId: "device:socket-2",
            portId: "port:device:socket-2:front:1",
          },
        },
      ],
    });
    const socketAt = { x: 400, y: 400 };
    const socketSize = { width: 40, height: 40 };
    const upstairs = await admin.mutation(api.floors.create, {
      objectId: "floor:cycle-2",
      buildingId,
      name: "Étage",
    });
    const place = async (
      deviceId: string,
      position: { x: number; y: number },
      size: { width: number; height: number },
      on = floorId,
    ) =>
      await admin.run(async (ctx) => {
        await setPlacement(ctx, deviceId, { floorId: on, position, size });
      });
    await place("device:socket", socketAt, socketSize);
    await place("device:socket-2", { x: 2000, y: 400 }, socketSize, upstairs);
    const placementOf = async (deviceId: string) =>
      await admin.run(async (ctx) => await placementRow(ctx, deviceId));
    const distance = (
      a: { x: number; y: number },
      b: { x: number; y: number },
    ) => Math.hypot(a.x - b.x, a.y - b.y);

    // Seen while on no floor: placed beside its socket, clear of it.
    librenms.state.fdb = [{ port_id: 101, mac_address: PC }];
    expect((await cycle(admin, siteId)).message).toContain(
      "1 MAC vue (1 passé en ligne, 1 placé près de sa prise).",
    );
    const placed = await placementOf("device:pc");
    expect(placed).toMatchObject({
      floorId,
      size: { width: 80, height: 80 },
    });
    if (!placed) throw new Error("expected the pc on the floor");
    expect(distance(placed.position, socketAt)).toBeLessThan(150);
    const { x, y } = placed.position;
    expect(
      x + 80 <= socketAt.x ||
        x >= socketAt.x + 40 ||
        y + 80 <= socketAt.y ||
        y >= socketAt.y + 40,
    ).toBe(true);
    expect(
      await admin.query(api.mapDocument.getFloorRevision, { floorId }),
    ).toBeGreaterThan(0);

    // A person moves it: the same socket keeps it there.
    await place("device:pc", { x: 1000, y: 1000 }, placed.size);
    await cycle(admin, siteId);
    expect((await placementOf("device:pc"))?.position).toEqual({
      x: 1000,
      y: 1000,
    });

    // Seen at a socket upstairs: it follows, through the map's operations.
    librenms.state.fdb = [{ port_id: 102, mac_address: PC }];
    expect((await cycle(admin, siteId)).message).toContain(
      "1 placé près de sa prise",
    );
    const moved = await placementOf("device:pc");
    if (!moved) throw new Error("expected the pc on the floor");
    expect(moved.floorId).toBe(upstairs);
    expect(distance(moved.position, { x: 2000, y: 400 })).toBeLessThan(150);
    expect(
      await admin.run(async (ctx) =>
        (await ctx.db.query("clientOperations").collect()).map(
          ({ kind, clientId, status }) => [kind, clientId, status],
        ),
      ),
    ).toEqual([
      ["device.place", "librenms", "applied"],
      ["device.unplace", "librenms", "applied"],
      ["device.place", "librenms", "applied"],
    ]);
  });

  it("places and brings online every device a first cycle sees, over as many transactions as it takes", async () => {
    const { admin, siteId } = await siteWithLibreNMS();
    const buildingId = await admin.mutation(api.buildings.create, {
      siteId,
      objectId: "building:many",
      name: "Bâtiment",
    });
    const floorId = await admin.mutation(api.floors.create, {
      objectId: "floor:many",
      buildingId,
      name: "RDC",
    });
    await admin.mutation(api.devices.create, {
      siteId,
      deviceId: "device:socket-2",
      type: "wall-port",
      identity: { name: "socket-2", macs: [] },
      cables: [
        {
          id: "cable:desk-2",
          a: { deviceId: "device:sw", portId: "port:device:sw:interface:2" },
          b: {
            deviceId: "device:socket-2",
            portId: "port:device:socket-2:front:1",
          },
        },
      ],
    });
    await admin.run(async (ctx) => {
      for (const [deviceId, x] of [
        ["device:socket", 400],
        ["device:socket-2", 1400],
      ] as const) {
        await setPlacement(ctx, deviceId, {
          floorId,
          position: { x, y: 400 },
          size: { width: 40, height: 40 },
        });
      }
    });
    // More placements than one transaction takes (`settlePages`), half at
    // each socket so that each has room around it.
    const count = 24;
    const pcs = Array.from({ length: count }, (_, i) => ({
      id: `device:desk-${i}`,
      mac: `00:aa:bb:cc:00:${String(i).padStart(2, "0")}`,
    }));
    for (const { id, mac } of pcs) {
      await admin.mutation(api.devices.create, {
        siteId,
        deviceId: id,
        type: "pc",
        identity: { name: id.replace("device:", ""), macs: [mac] },
      });
    }
    librenms.state.fdb = pcs.map(({ mac }, i) => ({
      port_id: i % 2 === 0 ? 101 : 102,
      mac_address: mac.replaceAll(":", ""),
    }));

    expect((await cycle(admin, siteId)).message).toContain(
      `${count} MAC vues (${count} passés en ligne, ${count} placés près de leur prise).`,
    );
    for (const { id } of pcs) {
      expect(await statusOf(admin, id)).toBe("up");
      expect(
        (await admin.run(async (ctx) => await placementRow(ctx, id)))?.floorId,
      ).toBe(floorId);
    }
  });

  it("holds a device seen at two new sockets about as recent, until a cycle tells", async () => {
    const { admin, siteId } = await siteWithLibreNMS();
    const buildingId = await admin.mutation(api.buildings.create, {
      siteId,
      objectId: "building:cycle",
      name: "Bâtiment",
    });
    const floorId = await admin.mutation(api.floors.create, {
      objectId: "floor:cycle",
      buildingId,
      name: "RDC",
    });
    await admin.mutation(api.devices.create, {
      siteId,
      deviceId: "device:socket-2",
      type: "wall-port",
      identity: { name: "socket-2", macs: [] },
      cables: [
        {
          id: "cable:desk-2",
          a: { deviceId: "device:sw", portId: "port:device:sw:interface:2" },
          b: {
            deviceId: "device:socket-2",
            portId: "port:device:socket-2:front:1",
          },
        },
      ],
    });
    const placementOf = async (deviceId: string) =>
      await admin.run(async (ctx) => await placementRow(ctx, deviceId));
    await admin.run(async (ctx) => {
      for (const [deviceId, x] of [
        ["device:socket", 400],
        ["device:socket-2", 2000],
      ] as const) {
        await setPlacement(ctx, deviceId, {
          floorId,
          position: { x, y: 400 },
          size: { width: 40, height: 40 },
        });
      }
    });
    const discoverAgain = async () =>
      await admin.run(async (ctx) => {
        const row = await ctx.db.query("siteCycles").first();
        if (row) await ctx.db.patch(row._id, { librenmsDiscoveryAt: 0 });
      });

    // Behind both sockets in one discovery: online, but nowhere yet.
    librenms.state.fdb = [
      { port_id: 101, mac_address: PC },
      { port_id: 102, mac_address: PC },
    ];
    expect((await cycle(admin, siteId)).message).toContain(
      "1 MAC vue (1 passé en ligne).",
    );
    expect(await statusOf(admin, "device:pc")).toBe("up");
    expect(await placementOf("device:pc")).toBeNull();
    // Again: the first undecided cycle did not make either socket known.
    await discoverAgain();
    await cycle(admin, siteId);
    expect(await placementOf("device:pc")).toBeNull();

    // Behind one only: it goes there.
    librenms.state.fdb = [{ port_id: 102, mac_address: PC }];
    await discoverAgain();
    expect((await cycle(admin, siteId)).message).toContain(
      "1 placé près de sa prise",
    );
    const placed = await placementOf("device:pc");
    expect(placed?.position.x).toBeGreaterThan(1800);

    // Then behind both again: it stays. The row says what was seen, and
    // that the place follows socket 2.
    librenms.state.fdb = [
      { port_id: 101, mac_address: PC },
      { port_id: 102, mac_address: PC },
    ];
    await discoverAgain();
    await cycle(admin, siteId);
    expect(await placementOf("device:pc")).toEqual(placed);
    const row = await admin.run(
      async (ctx) => await ctx.db.query("macSightings").first(),
    );
    expect(row).toMatchObject({
      switchId: "device:sw",
      socketId: "device:socket",
      decided: { socketId: "device:socket-2" },
    });
    expect(await statusOf(admin, "device:pc")).toBe("up");
    const locatedPorts = async () =>
      (
        await admin.query(api.history.forDevice, {
          deviceId: "device:pc",
          paginationOpts: { numItems: 20, cursor: null },
        })
      ).page
        .toReversed()
        .filter(({ kind }) => kind === "located")
        .map(({ place }) => place?.portName);
    expect(await locatedPorts()).toEqual(["GigabitEthernet1/0/2"]);
    // Brought back by an undo, it was not located at socket 1 either.
    await admin.run(
      async (ctx) => await recordArrival(ctx, "device:pc", Date.now()),
    );
    expect(await locatedPorts()).toEqual(["GigabitEthernet1/0/2"]);

    // Behind the other one only: it moved there.
    librenms.state.fdb = [{ port_id: 101, mac_address: PC }];
    await discoverAgain();
    expect((await cycle(admin, siteId)).message).toContain(
      "1 placé près de sa prise",
    );
    expect((await placementOf("device:pc"))?.position.x).toBeLessThan(600);
    // Though its row already saw socket 1, the move is in its history.
    expect(await locatedPorts()).toEqual([
      "GigabitEthernet1/0/2",
      "GigabitEthernet1/0/1",
    ]);
  });

  it("lists unknown MACs and makes an endpoint of one, next to its socket", async () => {
    const { admin, siteId } = await siteWithLibreNMS();
    const buildingId = await admin.mutation(api.buildings.create, {
      siteId,
      objectId: "building:cycle",
      name: "Bâtiment",
    });
    const floorId = await admin.mutation(api.floors.create, {
      objectId: "floor:cycle",
      buildingId,
      name: "RDC",
    });
    await admin.run(async (ctx) => {
      await setPlacement(ctx, "device:socket", {
        floorId,
        position: { x: 400, y: 400 },
        size: { width: 40, height: 40 },
      });
    });
    const LOOSE = macOf(4);
    librenms.state.fdb = [
      { port_id: 101, mac_address: STRANGER },
      // Port 2 is cabled to nothing.
      { port_id: 102, mac_address: LOOSE },
    ];
    expect((await cycle(admin, siteId)).message).toContain("2 inconnues");

    const unknown = await admin.query(api.unknownMacs.listForSite, { siteId });
    expect(unknown).toHaveLength(2);
    expect(unknown.find(({ mac }) => mac === STRANGER)).toMatchObject({
      switchName: "sw",
      portName: "GigabitEthernet1/0/1",
      socket: { id: "device:socket", name: "socket", placed: true },
    });
    expect(unknown.find(({ mac }) => mac === LOOSE)?.socket).toBeNull();

    expect(
      await admin.mutation(api.unknownMacs.createDevice, {
        type: "endpoint",
        siteId,
        mac: STRANGER,
        deviceId: "device:stranger",
        name: "  Imprimante  ",
      }),
    ).toEqual({
      location: { buildingId: "building:cycle", floorId: "floor:cycle" },
    });
    const created = await admin.run(
      async (ctx) =>
        await ctx.db
          .query("devices")
          .withIndex("by_object_id", (q) => q.eq("objectId", "device:stranger"))
          .unique(),
    );
    expect(created).toMatchObject({
      type: "endpoint",
      name: "Imprimante",
      macs: [STRANGER],
      metadata: { status: "up" },
      placement: { floorId },
    });
    const position = (
      await admin.run(async (ctx) => await placementRow(ctx, "device:stranger"))
    )?.position;
    if (!position) throw new Error("expected the endpoint on the floor");
    expect(Math.hypot(position.x - 400, position.y - 400)).toBeLessThan(150);
    expect(
      await admin.run(async (ctx) =>
        (await ctx.db.query("clientOperations").collect()).map(
          ({ kind, status }) => [kind, status],
        ),
      ),
    ).toEqual([["device.place", "applied"]]);
    expect(
      (await admin.query(api.unknownMacs.listForSite, { siteId })).map(
        ({ mac }) => mac,
      ),
    ).toEqual([LOOSE]);

    // Already carried now.
    await expect(
      admin.mutation(api.unknownMacs.createDevice, {
        type: "endpoint",
        siteId,
        mac: STRANGER,
        deviceId: "device:again",
        name: "Encore",
      }),
    ).rejects.toThrow("déjà celle de Imprimante");
    // Seen at no socket: created on no floor.
    expect(
      await admin.mutation(api.unknownMacs.createDevice, {
        type: "pc",
        siteId,
        mac: LOOSE,
        deviceId: "device:loose",
        name: "Portable",
        hostname: "pc-portable",
      }),
    ).toEqual({ location: null });

    expect(
      await admin.run(
        async (ctx) =>
          await ctx.db
            .query("devices")
            .withIndex("by_object_id", (q) => q.eq("objectId", "device:loose"))
            .unique(),
      ),
    ).toMatchObject({ type: "pc", hostname: "pc-portable" });

    const next = (await cycle(admin, siteId)).message;
    expect(next).toContain("2 MAC vues.");
  });

  it("ignores an unknown MAC for good, and restores it", async () => {
    const { admin, siteId } = await siteWithLibreNMS();
    const LOOSE = macOf(4);
    librenms.state.fdb = [
      { port_id: 101, mac_address: STRANGER },
      { port_id: 102, mac_address: LOOSE },
    ];
    await cycle(admin, siteId);
    const unknown = async () =>
      (await admin.query(api.unknownMacs.listForSite, { siteId })).map(
        ({ mac }) => mac,
      );
    const ignored = async () =>
      (await admin.query(api.unknownMacs.listIgnored, { siteId })).map(
        ({ mac }) => mac,
      );

    // Any notation names the same MAC, and ignoring twice changes nothing.
    await admin.mutation(api.unknownMacs.ignore, {
      siteId,
      macs: [STRANGER.toUpperCase().replaceAll(":", "-")],
    });
    await admin.mutation(api.unknownMacs.ignore, { siteId, macs: [STRANGER] });
    expect(await unknown()).toEqual([LOOSE]);
    expect(await ignored()).toEqual([STRANGER]);
    expect((await cycle(admin, siteId)).message).toContain("1 inconnue");

    // It outlives its sighting.
    librenms.state.fdb = [];
    await cycle(admin, siteId);
    await cycle(admin, siteId);
    expect(await sightings(admin)).toEqual([]);
    librenms.state.fdb = [{ port_id: 101, mac_address: STRANGER }];
    await cycle(admin, siteId);
    expect(await unknown()).toEqual([]);
    expect(await ignored()).toEqual([STRANGER]);

    await admin.mutation(api.unknownMacs.restore, { siteId, macs: [STRANGER] });
    await admin.mutation(api.unknownMacs.restore, { siteId, macs: [STRANGER] });
    expect(await ignored()).toEqual([]);
    expect(await unknown()).toEqual([STRANGER]);

    await expect(
      admin.mutation(api.unknownMacs.ignore, { siteId, macs: [PC] }),
    ).rejects.toThrow("est celle de pc");
    await expect(
      admin.mutation(api.unknownMacs.ignore, { siteId, macs: ["pas une MAC"] }),
    ).rejects.toThrow("illisible");
    await expect(
      admin.mutation(api.unknownMacs.ignore, {
        siteId: "site:gone",
        macs: [LOOSE],
      }),
    ).rejects.toThrow("n'existe plus");

    // A device that gains an ignored MAC takes it out of both lists.
    await admin.mutation(api.unknownMacs.ignore, { siteId, macs: [STRANGER] });
    await admin.mutation(api.devices.create, {
      siteId,
      deviceId: "device:phone",
      type: "endpoint",
      identity: { name: "Téléphone", macs: [STRANGER] },
    });
    expect(await ignored()).toEqual([]);
    expect(await unknown()).toEqual([]);
  });

  it("ignores and restores several MACs at once, all or none, and remembers where each was", async () => {
    const { admin, siteId } = await siteWithLibreNMS();
    const LOOSE = macOf(4);
    librenms.state.fdb = [
      { port_id: 101, mac_address: STRANGER },
      { port_id: 102, mac_address: LOOSE },
    ];
    await cycle(admin, siteId);
    const ignored = async () =>
      await admin.query(api.unknownMacs.listIgnored, { siteId });

    // One MAC a device carries refuses the whole request.
    await expect(
      admin.mutation(api.unknownMacs.ignore, {
        siteId,
        macs: [STRANGER, PC],
      }),
    ).rejects.toThrow("est celle de pc");
    expect(await ignored()).toEqual([]);

    await admin.mutation(api.unknownMacs.ignore, {
      siteId,
      macs: [STRANGER, LOOSE],
    });
    expect(await admin.query(api.unknownMacs.listForSite, { siteId })).toEqual(
      [],
    );

    // Gone from the network, each keeps the place it was ignored at.
    librenms.state.fdb = [];
    await cycle(admin, siteId);
    await cycle(admin, siteId);
    expect(await sightings(admin)).toEqual([]);
    expect(
      (await ignored()).find(({ mac }) => mac === STRANGER)?.lastSeen,
    ).toMatchObject({
      switchName: "sw",
      portName: "GigabitEthernet1/0/1",
      socketName: "socket",
    });

    await admin.mutation(api.unknownMacs.restore, {
      siteId,
      macs: [STRANGER, LOOSE],
    });
    expect(await ignored()).toEqual([]);
  });

  it("names no port of a switch mapped elsewhere since the offer", async () => {
    const { admin, siteId } = await siteWithLibreNMS({ defaultPorts: true });
    await cycle(admin, siteId);
    const offer = { deviceId: "device:sw" };
    const remap = async (switchIds: Array<string>, id = STACK) =>
      await admin.mutation(api.librenms.saveSettings, {
        siteId,
        baseUrl: LIBRENMS,
        settings: {
          switches: switchIds.map((switchId) => ({
            switchId,
            device: { id, name: "pile" },
          })),
        },
      });

    await remap(["device:sw"], STACK + 1);
    expect(await admin.query(api.librenms.portNameOffer, offer)).toBeNull();
    await expect(
      admin.mutation(api.librenms.adoptPortNames, offer),
    ).rejects.toThrow("ne propose plus");
    // Nor one that now shares its LibreNMS device with another.
    await remap(["device:sw", "device:core"]);
    expect(await admin.query(api.librenms.portNameOffer, offer)).toBeNull();
    await remap(["device:sw"]);
    // Nor one offered by another LibreNMS than the site reads now.
    const moveLibreNMS = async (baseUrl: string) =>
      await admin.run(async (ctx) => {
        const row = await ctx.db.query("integrations").first();
        if (row) await ctx.db.patch(row._id, { baseUrl });
      });
    await moveLibreNMS("https://other-librenms.test");
    expect(await admin.query(api.librenms.portNameOffer, offer)).toBeNull();
    await moveLibreNMS(LIBRENMS);
    expect(await admin.mutation(api.librenms.adoptPortNames, offer)).toBe(3);
  });

  it("offers nothing when LibreNMS's names are the default ones", async () => {
    const { admin, siteId } = await siteWithLibreNMS({ defaultPorts: true });
    // As many Ethernet ports as the switch has, named as its own.
    librenms.state.ports = Array.from({ length: 24 }, (_, i) => ({
      port_id: 201 + i,
      ifIndex: 1 + i,
      ifName: String(i + 1),
      ifType: "ethernetCsmacd",
    }));
    await cycle(admin, siteId);
    expect(
      await admin.query(api.librenms.portNameOffer, { deviceId: "device:sw" }),
    ).toBeNull();
  });

  /**
   * A floor with the socket on it, a cycle started, and its sightings of the
   * pc at the socket recorded, as if its action stopped right after.
   */
  const recordedOnly = async () => {
    const site = await siteWithLibreNMS();
    const { admin, siteId } = site;
    const buildingId = await admin.mutation(api.buildings.create, {
      siteId,
      objectId: "building:settle",
      name: "Bâtiment",
    });
    const floorId = await admin.mutation(api.floors.create, {
      objectId: "floor:settle",
      buildingId,
      name: "RDC",
    });
    await admin.run(async (ctx) => {
      await setPlacement(ctx, "device:socket", {
        floorId,
        position: { x: 400, y: 400 },
        size: { width: 40, height: 40 },
      });
    });
    await admin.mutation(api.collection.refresh, { siteId });
    const cycleId = await admin.run(
      async (ctx) =>
        (await ctx.db.query("siteCycles").first())?.running?.cycleId,
    );
    if (!cycleId) throw new Error("expected a running cycle");
    const recorded = await admin.mutation(
      internal.librenmsCycle.recordSightings,
      {
        siteId,
        cycleId,
        baseUrl: LIBRENMS,
        readSwitches: [{ switchId: "device:sw", status: "up" }],
        links: [],
        presence: [],
        sightings: [
          {
            mac: PC,
            portId: "port:device:sw:interface:1",
            switchId: "device:sw",
            socketId: "device:socket",
          },
        ],
        socketSightings: [{ mac: PC, socketId: "device:socket" }],
        tables: [],
      },
    );
    expect(recorded?.pending).toHaveLength(1);
    return { ...site, floorId };
  };
  const pcPlacement = async (admin: TestClient) =>
    await admin.run(async (ctx) => await placementRow(ctx, "device:pc"));
  const pagesLeft = async (admin: TestClient) =>
    await admin.run(
      async (ctx) => (await ctx.db.query("cycleSettlements").collect()).length,
    );

  it("settles what a cycle recorded but did not settle with the next read", async () => {
    const { admin, floorId } = await recordedOnly();
    expect(await pcPlacement(admin)).toBeNull();
    expect(await statusOf(admin, "device:pc")).toBeNull();

    // The cycle's action reads the switch again, sees nothing new, and
    // settles what was left: the pc goes next to its socket and online.
    await admin.finishAllScheduledFunctions(() => {});
    expect((await pcPlacement(admin))?.floorId).toBe(floorId);
    expect(await statusOf(admin, "device:pc")).toBe("up");
    expect(await pagesLeft(admin)).toBe(0);
  });

  it("leaves a device where a person put it after its sightings were recorded", async () => {
    const { admin, floorId } = await recordedOnly();
    setSystemTime(new Date(Date.now() + 1_000));
    const put = { x: 1000, y: 1000 };
    await admin.run(async (ctx) => {
      await setPlacement(ctx, "device:pc", {
        floorId,
        position: put,
        size: { width: 80, height: 80 },
      });
      const row = await ctx.db
        .query("devicePositions")
        .withIndex("by_device", (q) => q.eq("deviceId", "device:pc"))
        .unique();
      if (row) await ctx.db.patch(row._id, { updatedAt: Date.now() });
    });

    await admin.finishAllScheduledFunctions(() => {});
    expect((await pcPlacement(admin))?.position).toEqual(put);
    // Nor is it located at the socket it was not moved to.
    expect(
      await admin.run(async (ctx) =>
        (await ctx.db.query("deviceEvents").collect()).filter(
          (event) => event.deviceId === "device:pc" && event.kind === "located",
        ),
      ),
    ).toEqual([]);
    expect(await pagesLeft(admin)).toBe(0);
  });

  it("drops what was decided from a LibreNMS the site no longer reads, or for a site since archived", async () => {
    for (const change of ["moved", "archived"] as const) {
      const { admin, siteId } = await recordedOnly();
      await admin.run(async (ctx) => {
        if (change === "moved") {
          const row = await ctx.db.query("integrations").first();
          if (row)
            await ctx.db.patch(row._id, { baseUrl: "https://other.test" });
        }
      });
      if (change === "archived") {
        await admin.mutation(api.sites.setArchived, { siteId, archived: true });
      }
      await admin.action(internal.librenmsCycle.drainSettlements, { siteId });
      expect(await pagesLeft(admin)).toBe(0);
      expect(await sightings(admin)).toEqual([]);
      expect(await pcPlacement(admin)).toBeNull();
      expect(await statusOf(admin, "device:pc")).toBeNull();
    }
  });

  it("records nothing once LibreNMS was removed during the read", async () => {
    const { admin, siteId } = await siteWithLibreNMS();
    await admin.mutation(api.collection.refresh, { siteId });
    const cycleId = await admin.run(
      async (ctx) =>
        (await ctx.db.query("siteCycles").first())?.running?.cycleId,
    );
    if (!cycleId) throw new Error("expected a running cycle");
    await admin.mutation(api.integrations.remove, { siteId, kind: "librenms" });
    expect(
      await admin.mutation(internal.librenmsCycle.recordSightings, {
        siteId,
        cycleId,
        baseUrl: LIBRENMS,
        readSwitches: [{ switchId: "device:sw", status: "up" }],
        links: [{ portId: "port:device:sw:interface:2", link: "up" }],
        presence: [],
        sightings: [
          {
            mac: PC,
            portId: "port:device:sw:interface:2",
            switchId: "device:sw",
          },
        ],
        socketSightings: [],
        tables: [],
      }),
    ).toBeNull();
    expect(await sightings(admin)).toEqual([]);
    expect(await statusOf(admin, "device:pc")).toBeNull();
    expect(await statusOf(admin, "device:sw")).toBeNull();
  });
});

describe("paced", () => {
  it("waits and writes again while the deployment refuses writes for their rate, and only then", async () => {
    const waits: Array<number> = [];
    const wait = (ms: number) => {
      waits.push(ms);
      return Promise.resolve();
    };
    let calls = 0;
    const written = await paced(() => {
      calls += 1;
      return calls < 3
        ? Promise.reject(
            new Error('{"code":"TooManyWrites","message":"Too many writes"}'),
          )
        : Promise.resolve("written");
    }, wait);
    expect(written).toBe("written");
    expect(waits).toEqual([1_000, 2_000]);

    await expect(
      paced(() => Promise.reject(new Error("Cet étage n'existe plus.")), wait),
    ).rejects.toThrow("Cet étage n'existe plus.");
    expect(waits).toHaveLength(2);
  });
});
