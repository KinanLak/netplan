import type { MutationCtx, QueryCtx } from "../_generated/server";
import { positionOf } from "../lib/devicePositions";
import { positionRowOf } from "../lib/mapRegion";

export type TestPlacement = {
  floorId: string;
  position: { x: number; y: number };
  size: { width: number; height: number };
};

/**
 * Puts an existing device row on a floor, or off any with `null`, as the map
 * operations store it: the floor on the device, the rest beside it.
 */
export const setPlacement = async (
  ctx: MutationCtx,
  deviceId: string,
  placement: TestPlacement | null,
) => {
  const row = await ctx.db
    .query("devices")
    .withIndex("by_object_id", (q) => q.eq("objectId", deviceId))
    .unique();
  if (!row) throw new Error(`no device ${deviceId}`);
  await ctx.db.patch(row._id, {
    placement: placement ? { floorId: placement.floorId } : undefined,
  });
  const position = await positionOf(ctx, deviceId);
  if (position) await ctx.db.delete(position._id);
  if (placement) {
    await ctx.db.insert("devicePositions", {
      deviceId,
      ...placement,
      row: positionRowOf(placement.position),
      updatedAt: 0,
      updatedBy: "test",
    });
  }
};

/** Where a device stands, or `null` when it is on no floor. */
export const placementOf = async (
  ctx: QueryCtx,
  deviceId: string,
): Promise<TestPlacement | null> => {
  const position = await positionOf(ctx, deviceId);
  return position
    ? {
        floorId: position.floorId,
        position: position.position,
        size: position.size,
      }
    : null;
};
