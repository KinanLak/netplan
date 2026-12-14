/** How often an open page renews its presence. */
export const PRESENCE_HEARTBEAT_MS = 5_000;

/**
 * How long a page stays online after its last heartbeat: three heartbeats
 * missed, so a slow network does not make an avatar blink.
 */
export const PRESENCE_LEASE_MS = 3 * PRESENCE_HEARTBEAT_MS;

/** A user's avatar hue, the same on every page and for every viewer. */
export function colorHueFor(userId: string): number {
  let hash = 0;
  for (let i = 0; i < userId.length; i += 1) {
    hash = (hash * 31 + userId.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) % 360;
}
