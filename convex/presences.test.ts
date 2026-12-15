import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { api, internal } from "./_generated/api";
import {
  createSignedInUser,
  createTestSite,
  testBackend,
} from "./_test/auth.setup";
import type { TestBackend } from "./_test/auth.setup";
import type { Role } from "./lib/roles";
import { PRESENCE_LEASE_MS, colorHueFor } from "./lib/presence";

let counter = 0;

async function signedIn(t: TestBackend, role: Role = "reader") {
  const user = await createSignedInUser(t, role);
  return { ...user, client: t.withIdentity(user.identity) };
}

async function freshFloor(t: TestBackend) {
  counter += 1;
  const { client: editor } = await signedIn(t, "admin");
  const siteId = await createTestSite(editor);
  const buildingId = await editor.mutation(api.buildings.create, {
    siteId,
    objectId: `building:presence:${counter}`,
    name: "B",
  });
  return await editor.mutation(api.floors.create, {
    objectId: `floor:presence:${counter}`,
    buildingId,
    name: "Floor",
  });
}

const rows = (t: TestBackend) =>
  t.run((ctx) => ctx.db.query("pagePresences").collect());

const leases = (t: TestBackend) =>
  t.run((ctx) => ctx.db.query("presenceLeases").collect());

const pendingExpiries = (t: TestBackend) =>
  t.run(async (ctx) =>
    (await ctx.db.system.query("_scheduled_functions").collect()).filter(
      (job) => job.name.includes("presences") && job.state.kind === "pending",
    ),
  );

afterEach(() => {
  setSystemTime();
});

describe("presences", () => {
  it("shows each signed-in user under their own name and colour", async () => {
    const t = testBackend();
    const floorA = await freshFloor(t);
    const floorB = await freshFloor(t);
    const alice = await signedIn(t);
    const bob = await signedIn(t, "editor");

    await alice.client.mutation(api.presences.updateOnlineUser, {
      clientId: "client:alice",
      floorId: floorA,
      active: false,
      visible: false,
    });
    await bob.client.mutation(api.presences.updateOnlineUser, {
      clientId: "client:bob",
      floorId: floorB,
      active: false,
      visible: false,
    });

    const byUser = new Map(
      (await alice.client.query(api.presences.list, {})).map((p) => [
        p.userId,
        p,
      ]),
    );
    expect(byUser.size).toBe(2);
    expect(byUser.get(alice.userId)).toMatchObject({
      displayName: alice.name,
      colorHue: colorHueFor(alice.userId),
      floorId: floorA,
    });
    expect(byUser.get(bob.userId)?.displayName).toBe(bob.name);
    expect(byUser.get(bob.userId)?.floorId).toBe(floorB);
  });

  it("keeps one row per page and lists every open page", async () => {
    const t = testBackend();
    const floorA = await freshFloor(t);
    const floorB = await freshFloor(t);
    const alice = await signedIn(t);

    for (const [clientId, floorId] of [
      ["client:tab-1", floorA],
      ["client:tab-1", floorA],
      ["client:tab-2", floorB],
    ]) {
      await alice.client.mutation(api.presences.updateOnlineUser, {
        clientId,
        floorId,
        active: false,
        visible: false,
      });
    }

    expect(await rows(t)).toHaveLength(2);
    const presences = await alice.client.query(api.presences.list, {});
    expect(presences.map((p) => p.clientId).toSorted()).toEqual([
      "client:tab-1",
      "client:tab-2",
    ]);
  });

  it("marks a page active when it arrives, changes floor or is brought back, and writes nothing else at a heartbeat", async () => {
    const t = testBackend();
    const floorA = await freshFloor(t);
    const floorB = await freshFloor(t);
    const alice = await signedIn(t);
    const start = Date.now();
    const beat = async (at: number, floorId: string, active: boolean) => {
      setSystemTime(start + at);
      await alice.client.mutation(api.presences.updateOnlineUser, {
        clientId: "client:tab",
        floorId,
        active,
        visible: false,
      });
      const [row] = await rows(t);
      const [lease] = await leases(t);
      return { row, expiresAt: lease.expiresAt };
    };

    const arrived = await beat(0, floorA, true);
    expect(arrived.row.activeAt).toBeJustAfter(start);
    const heartbeat = await beat(2_000, floorA, false);
    // The row `list` reads stays as it was: no subscriber wakes up.
    expect(heartbeat.row).toEqual(arrived.row);
    expect(heartbeat.expiresAt).toBeJustAfter(
      start + 2_000 + PRESENCE_LEASE_MS,
    );
    expect((await beat(4_000, floorA, true)).row.activeAt).toBeJustAfter(
      start + 4_000,
    );
    expect((await beat(6_000, floorB, false)).row.activeAt).toBeJustAfter(
      start + 6_000,
    );
  });

  it("drops a page once its heartbeats stop, and keeps one that goes on", async () => {
    const t = testBackend();
    const floorId = await freshFloor(t);
    const alice = await signedIn(t);
    const bob = await signedIn(t);
    const start = Date.now();
    const beat = async (client: typeof alice.client, clientId: string) =>
      await client.mutation(api.presences.updateOnlineUser, {
        clientId,
        floorId,
        active: false,
        visible: false,
      });

    await beat(alice.client, "client:alice");
    await beat(bob.client, "client:bob");
    expect(await pendingExpiries(t)).toHaveLength(2);

    // Bob's page goes to sleep; Alice's keeps beating.
    setSystemTime(start + PRESENCE_LEASE_MS - 1_000);
    await beat(alice.client, "client:alice");
    expect(await pendingExpiries(t)).toHaveLength(2);

    setSystemTime(start + PRESENCE_LEASE_MS + 1_000);
    const [aliceRow] = (await rows(t)).filter(
      (row) => row.userId === alice.userId,
    );
    const [bobRow] = (await rows(t)).filter((row) => row.userId === bob.userId);
    await t.mutation(internal.presences.expire, { presenceId: aliceRow._id });
    await t.mutation(internal.presences.expire, { presenceId: bobRow._id });

    const listed = await alice.client.query(api.presences.list, {});
    expect(listed.map((p) => p.clientId)).toEqual(["client:alice"]);
    expect(await leases(t)).toHaveLength(1);
    // Alice's expiry comes back when her renewed lease ends.
    expect(await pendingExpiries(t)).toHaveLength(3);
  });

  it("never removes another user's page that shares its clientId", async () => {
    const t = testBackend();
    const floorId = await freshFloor(t);
    const alice = await signedIn(t);
    const bob = await signedIn(t);

    for (const user of [alice, bob]) {
      await user.client.mutation(api.presences.updateOnlineUser, {
        clientId: "client:shared",
        floorId,
        active: true,
        visible: false,
      });
    }

    const listed = await bob.client.query(api.presences.list, {});
    expect(listed.map((p) => p.userId).toSorted()).toEqual(
      [alice.userId, bob.userId].toSorted(),
    );
    expect(await leases(t)).toHaveLength(2);
  });

  it("brings back a page whose lease ran out behind the page its user is on, unless it is on screen", async () => {
    const t = testBackend();
    const floorA = await freshFloor(t);
    const floorB = await freshFloor(t);
    const alice = await signedIn(t);
    const start = Date.now();
    const beat = (
      clientId: string,
      floorId: string,
      active: boolean,
      visible = false,
    ) =>
      alice.client.mutation(api.presences.updateOnlineUser, {
        clientId,
        floorId,
        active,
        visible,
      });

    await beat("client:hidden", floorB, true);
    setSystemTime(start + 1_000);
    await beat("client:shown", floorA, true);

    // The hidden tab is throttled past its lease and comes back later.
    setSystemTime(start + PRESENCE_LEASE_MS + 2_000);
    const [hidden] = (await rows(t)).filter(
      (row) => row.clientId === "client:hidden",
    );
    await t.mutation(internal.presences.expire, { presenceId: hidden._id });
    await beat("client:hidden", floorB, false);

    const byClient = new Map(
      (await alice.client.query(api.presences.list, {})).map((p) => [
        p.clientId,
        p.activeAt,
      ]),
    );
    expect(byClient.get("client:hidden")).toBeLessThan(
      byClient.get("client:shown") ?? 0,
    );

    // The page on screen loses its network past its lease and reconnects.
    setSystemTime(start + 2 * PRESENCE_LEASE_MS + 4_000);
    const [shown] = (await rows(t)).filter(
      (row) => row.clientId === "client:shown",
    );
    await t.mutation(internal.presences.expire, { presenceId: shown._id });
    await beat("client:shown", floorA, false, true);

    const reconnected = new Map(
      (await alice.client.query(api.presences.list, {})).map((p) => [
        p.clientId,
        p.activeAt,
      ]),
    );
    expect(reconnected.get("client:shown")).toBeGreaterThan(
      reconnected.get("client:hidden") ?? 0,
    );
  });

  it("removes only the caller's own page", async () => {
    const t = testBackend();
    const floorId = await freshFloor(t);
    const alice = await signedIn(t);
    const bob = await signedIn(t);

    await alice.client.mutation(api.presences.updateOnlineUser, {
      clientId: "client:alice",
      floorId,
      active: false,
      visible: false,
    });
    await bob.client.mutation(api.presences.remove, {
      clientId: "client:alice",
    });
    expect(await rows(t)).toHaveLength(1);

    await alice.client.mutation(api.presences.remove, {
      clientId: "client:alice",
    });
    expect(await rows(t)).toHaveLength(0);
    expect(await leases(t)).toHaveLength(0);
  });

  it("rejects unknown floors", async () => {
    const t = testBackend();
    const alice = await signedIn(t);

    let message = "";
    try {
      await alice.client.mutation(api.presences.updateOnlineUser, {
        clientId: "client:alice",
        floorId: "floor:missing",
        active: false,
        visible: false,
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(message).toContain("Cet étage n'existe plus.");
  });
});
