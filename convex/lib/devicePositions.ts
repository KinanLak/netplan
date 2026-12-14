// Where placed devices stand (ADR 0046). A device with a placement has one
// `devicePositions` row on the same floor; nothing else writes them but the
// map operations, which keep the two together.
import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";

export type PlacedDevice = {
  device: Doc<"devices">;
  position: Doc<"devicePositions">;
};

/** The devices placed on a floor, each with where it stands. */
export const placedDevicesOn = async (
  ctx: QueryCtx,
  floorId: string,
): Promise<Array<PlacedDevice>> => {
  const [devices, positions] = await Promise.all([
    ctx.db
      .query("devices")
      .withIndex("by_floor", (q) => q.eq("placement.floorId", floorId))
      .collect(),
    ctx.db
      .query("devicePositions")
      .withIndex("by_floor", (q) => q.eq("floorId", floorId))
      .collect(),
  ]);
  const byDevice = new Map(positions.map((row) => [row.deviceId, row]));
  return devices.flatMap((device) => {
    const position = byDevice.get(device.objectId);
    return position ? [{ device, position }] : [];
  });
};

/** Where a device stands, if it is placed. */
export const positionOf = async (ctx: QueryCtx, deviceId: string) =>
  await ctx.db
    .query("devicePositions")
    .withIndex("by_device", (q) => q.eq("deviceId", deviceId))
    .unique();
