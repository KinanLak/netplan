import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import { readerQuery, readerMutation } from "./lib/functions";
import { PRESENCE_LEASE_MS, colorHueFor } from "./lib/presence";

const onlineUserShape = v.object({
  clientId: v.string(),
  userId: v.string(),
  displayName: v.string(),
  colorHue: v.number(),
  floorId: v.string(),
  activeAt: v.number(),
});

const leaseOf = (ctx: MutationCtx, presenceId: Id<"pagePresences">) =>
  ctx.db
    .query("presenceLeases")
    .withIndex("by_presence", (q) => q.eq("presenceId", presenceId))
    .unique();

const checkFloor = async (ctx: MutationCtx, floorId: string) => {
  const floor = await ctx.db
    .query("floors")
    .withIndex("by_object_id", (q) => q.eq("objectId", floorId))
    .unique();
  if (!floor) throw new ConvexError("Cet étage n'existe plus.");
};

/** Removes a page's presence with its lease; its pending expiry finds nothing. */
export const deletePagePresence = async (
  ctx: MutationCtx,
  presence: Doc<"pagePresences">,
) => {
  const lease = await leaseOf(ctx, presence._id);
  if (lease) await ctx.db.delete(lease._id);
  await ctx.db.delete(presence._id);
};

// Heartbeats renew a lease in a table of its own: `list` reads only the
// presences, which change when a page arrives, leaves, changes floor or is
// brought back, so a heartbeat wakes no subscriber. A page that closes
// without `pagehide` goes when its lease runs out.
export const updateOnlineUser = readerMutation({
  args: {
    clientId: v.string(),
    floorId: v.string(),
    // The page was focused or shown since its last heartbeat.
    active: v.boolean(),
    // The page is on screen now.
    visible: v.boolean(),
  },
  returns: v.null(),
  handler: async (ctx, { clientId, floorId, active, visible }) => {
    const now = Date.now();
    const expiresAt = now + PRESENCE_LEASE_MS;
    const pages = await ctx.db
      .query("pagePresences")
      .withIndex("by_client", (q) => q.eq("clientId", clientId))
      .collect();
    const current = pages.find((page) => page.userId === ctx.user.id);

    if (!current) {
      await checkFloor(ctx, floorId);
      // Another user's page under this clientId goes when its own lease ends:
      // a caller removes only its own pages, as in `remove`.
      const presenceId = await ctx.db.insert("pagePresences", {
        clientId,
        userId: ctx.user.id,
        displayName: ctx.user.name,
        floorId,
        // A page whose lease ran out comes back with a plain heartbeat: from
        // a throttled background tab it must not pass for the page the user
        // is looking at, and from a page on screen that reconnects it is.
        activeAt: active || visible ? now : 0,
        updatedAt: now,
      });
      await ctx.db.insert("presenceLeases", { presenceId, expiresAt });
      await ctx.scheduler.runAt(expiresAt, internal.presences.expire, {
        presenceId,
      });
      return null;
    }

    // Every page heartbeats, so the time of the last heartbeat says nothing
    // about which page the user is looking at; arriving on a floor or coming
    // back to the page does.
    const moved = current.floorId !== floorId;
    if (moved) await checkFloor(ctx, floorId);
    if (moved || active || current.displayName !== ctx.user.name) {
      await ctx.db.patch(current._id, {
        displayName: ctx.user.name,
        floorId,
        activeAt: moved || active ? now : current.activeAt,
        updatedAt: now,
      });
    }

    const lease = await leaseOf(ctx, current._id);
    if (lease) {
      await ctx.db.patch(lease._id, { expiresAt });
    } else {
      await ctx.db.insert("presenceLeases", {
        presenceId: current._id,
        expiresAt,
      });
      await ctx.scheduler.runAt(expiresAt, internal.presences.expire, {
        presenceId: current._id,
      });
    }
    return null;
  },
});

/**
 * Runs when a page's lease was due to end: removes the page unless a
 * heartbeat renewed it, and otherwise comes back when the renewed lease
 * ends. One pending run per page, whatever the number of heartbeats.
 */
export const expire = internalMutation({
  args: { presenceId: v.id("pagePresences") },
  returns: v.null(),
  handler: async (ctx, { presenceId }) => {
    const lease = await leaseOf(ctx, presenceId);
    if (lease && lease.expiresAt > Date.now()) {
      await ctx.scheduler.runAt(lease.expiresAt, internal.presences.expire, {
        presenceId,
      });
      return null;
    }
    if (lease) await ctx.db.delete(lease._id);
    const presence = await ctx.db.get(presenceId);
    if (presence) await ctx.db.delete(presence._id);
    return null;
  },
});

export const remove = readerMutation({
  args: { clientId: v.string() },
  returns: v.null(),
  handler: async (ctx, { clientId }) => {
    const pages = await ctx.db
      .query("pagePresences")
      .withIndex("by_client", (q) => q.eq("clientId", clientId))
      .collect();

    for (const page of pages) {
      if (page.userId === ctx.user.id) await deletePagePresence(ctx, page);
    }

    return null;
  },
});

export const list = readerQuery({
  args: {},
  returns: v.array(onlineUserShape),
  handler: async (ctx) => {
    // One entry per live page: which of a user's pages to show depends on
    // which one the user was active on last.
    const presences = await ctx.db.query("pagePresences").collect();

    return presences.map((presence) => ({
      clientId: presence.clientId,
      userId: presence.userId,
      displayName: presence.displayName,
      colorHue: colorHueFor(presence.userId),
      floorId: presence.floorId,
      activeAt: presence.activeAt,
    }));
  },
});
