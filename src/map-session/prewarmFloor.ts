import type { ConvexReactClient } from "convex/react";
import { api } from "../../convex/_generated/api";

// What the map subscribes to for a floor: `MapDocumentProvider`'s
// collections and the canvas's path ends and seen sockets. A query added
// there belongs here.
const FLOOR_QUERIES = [
  api.mapDocument.getFloorDevices,
  api.mapDocument.getFloorWalls,
  api.mapDocument.getFloorPorts,
  api.mapDocument.getFloorCables,
  api.mapDocument.getFloorRevision,
  api.mapDocument.getFloorOverlay,
  api.mapDocument.getFloorLabels,
  api.mapDocument.getFloorPathEnds,
  api.mapDocument.getFloorSeenSockets,
] as const;

/**
 * Asks for a floor's queries before the map knows it opens that floor: the
 * map waits for the list of floors to check the one a URL names, a round
 * trip its own queries no longer wait for. They are the same subscriptions
 * once the map opens the floor.
 */
export const prewarmFloor = (convex: ConvexReactClient, floorId: string) => {
  for (const query of FLOOR_QUERIES) {
    convex.prewarmQuery({ query, args: { floorId } });
  }
};
