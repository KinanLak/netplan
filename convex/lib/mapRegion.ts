// What a map operation reads around the places it touches (ADR 0047), rather
// than every wall and device of the floor: walls and positions carry the
// row of the grid their top edge starts in, and a region reads its rows one
// index range each, between the columns it spans.
import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";

export const GRID_SIZE = 20;

/** Devices are read by bands of this height. */
export const POSITION_ROW_HEIGHT = 100;

/**
 * How far a wall reaches past its start: half a block before it, and its
 * length plus half a block after. A wall is at most one cell long.
 */
export const MAX_WALL_LENGTH = GRID_SIZE;
const WALL_REACH = MAX_WALL_LENGTH + GRID_SIZE / 2;

/** Above this many rows, one range across them all costs less. */
const MAX_ROW_RANGES = 200;

export type Rect = { x: number; y: number; width: number; height: number };

/** The largest device a floor has held, so a region knows how far to look. */
export type Extent = { width: number; height: number };

export const wallRowOf = (start: { y: number }) =>
  Math.floor(start.y / GRID_SIZE);

export const positionRowOf = (position: { y: number }) =>
  Math.floor(position.y / POSITION_ROW_HEIGHT);

/** The smallest rectangle holding all of `rects`, or `null` for none. */
export const boundsOf = (rects: Iterable<Rect>): Rect | null => {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const rect of rects) {
    if (![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)) {
      continue;
    }
    x0 = Math.min(x0, rect.x);
    y0 = Math.min(y0, rect.y);
    x1 = Math.max(x1, rect.x + rect.width);
    y1 = Math.max(y1, rect.y + rect.height);
  }
  return x0 === Infinity
    ? null
    : { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
};

const rowsBetween = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** The walls of a floor that may touch `region`, edges included. */
export const wallsAround = async (
  ctx: QueryCtx,
  floorId: string,
  region: Rect,
): Promise<Array<Doc<"walls">>> => {
  const xFrom = region.x - WALL_REACH;
  const xTo = region.x + region.width + WALL_REACH;
  const rowFrom = wallRowOf({ y: region.y - WALL_REACH });
  const rowTo = wallRowOf({ y: region.y + region.height + WALL_REACH });
  if (rowTo - rowFrom + 1 > MAX_ROW_RANGES) {
    const rows = await ctx.db
      .query("walls")
      .withIndex("by_floor_row", (q) =>
        q.eq("floorId", floorId).gte("row", rowFrom).lte("row", rowTo),
      )
      .collect();
    return rows.filter((row) => row.start.x >= xFrom && row.start.x <= xTo);
  }
  return (
    await Promise.all(
      rowsBetween(rowFrom, rowTo).map((row) =>
        ctx.db
          .query("walls")
          .withIndex("by_floor_row", (q) =>
            q
              .eq("floorId", floorId)
              .eq("row", row)
              .gte("start.x", xFrom)
              .lte("start.x", xTo),
          )
          .collect(),
      ),
    )
  ).flat();
};

/**
 * The positions on a floor whose device may touch `region`, edges included,
 * given the largest device the floor has held.
 */
export const positionsAround = async (
  ctx: QueryCtx,
  floorId: string,
  region: Rect,
  extent: Extent,
): Promise<Array<Doc<"devicePositions">>> => {
  const xFrom = region.x - extent.width;
  const xTo = region.x + region.width;
  const rowFrom = positionRowOf({ y: region.y - extent.height });
  const rowTo = positionRowOf({ y: region.y + region.height });
  const rows =
    rowTo - rowFrom + 1 > MAX_ROW_RANGES
      ? await ctx.db
          .query("devicePositions")
          .withIndex("by_floor_row", (q) =>
            q.eq("floorId", floorId).gte("row", rowFrom).lte("row", rowTo),
          )
          .collect()
      : (
          await Promise.all(
            rowsBetween(rowFrom, rowTo).map((row) =>
              ctx.db
                .query("devicePositions")
                .withIndex("by_floor_row", (q) =>
                  q
                    .eq("floorId", floorId)
                    .eq("row", row)
                    .gte("position.x", xFrom)
                    .lte("position.x", xTo),
                )
                .collect(),
            ),
          )
        ).flat();
  return rows.filter(
    ({ position, size }) =>
      position.x <= region.x + region.width &&
      position.x + size.width >= region.x &&
      position.y <= region.y + region.height &&
      position.y + size.height >= region.y,
  );
};
