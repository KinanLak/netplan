import { describe, expect, it } from "bun:test";
import type { FloorId } from "@/types/map";
import { activePresences, othersOn } from "./presence";
import type { RawPresence, SelfPresence } from "./presence";

const raw = (over: Partial<RawPresence>): RawPresence => ({
  clientId: "c",
  userId: "u",
  displayName: "Name",
  colorHue: 100,
  floorId: "floor:a",
  activeAt: 1_000,
  ...over,
});

const self: SelfPresence = {
  clientId: "client:self",
  userId: "user:self",
  displayName: "Moi",
  colorHue: 42,
  floorId: "floor:a" as FloorId,
};

describe("activePresences", () => {
  it("shows a user on the page they were active on last, not the one that spoke last", () => {
    const result = activePresences(
      [
        raw({
          userId: "bob",
          clientId: "idle-tab",
          floorId: "floor:b",
          activeAt: 2_000,
        }),
        raw({
          userId: "bob",
          clientId: "used-tab",
          activeAt: 8_000,
        }),
      ],
      null,
    );
    expect(result).toHaveLength(1);
    expect(result[0]?.clientId).toBe("used-tab");
  });

  it("injects self with fresh data on its current floor", () => {
    const result = activePresences([], self);
    const me = result.find((p) => p.userId === "user:self");
    expect(me).toBeDefined();
    expect(me?.isSelf).toBe(true);
    expect(me?.floorId).toBe("floor:a");
  });

  it("shows the user on this page's floor even when another of their tabs spoke last", () => {
    const result = activePresences(
      [
        raw({
          userId: "user:self",
          clientId: "client:other-tab",
          floorId: "floor:old",
        }),
      ],
      self,
    );
    expect(result).toHaveLength(1);
    expect(result[0]?.floorId).toBe("floor:a");
    expect(result[0]?.isSelf).toBe(true);
  });

  it("flags other users as not self", () => {
    const result = activePresences([raw({ userId: "user:other" })], self);
    expect(result.find((p) => p.userId === "user:other")?.isSelf).toBe(false);
  });

  it("does not inject self when it has no floor", () => {
    const result = activePresences([], { ...self, floorId: null });
    expect(result).toHaveLength(0);
  });
});

describe("othersOn", () => {
  it("leaves the signed-in user out and sorts the others by name", () => {
    const others = othersOn(
      [
        { ...raw({ userId: "c", displayName: "Charlie" }), isSelf: false },
        { ...raw({ userId: "me", displayName: "Moi" }), isSelf: true },
        { ...raw({ userId: "e", displayName: "Émile" }), isSelf: false },
        { ...raw({ userId: "a", displayName: "Alice" }), isSelf: false },
        {
          ...raw({ userId: "z", displayName: "Zoé", floorId: "floor:b" }),
          isSelf: false,
        },
      ],
      (presence) => presence.floorId === "floor:a",
    );
    expect(others.map((p) => p.displayName)).toEqual([
      "Alice",
      "Charlie",
      "Émile",
    ]);
  });
});
