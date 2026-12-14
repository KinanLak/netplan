// A component's functions are reached only through the app, never by a
// client, so this public builder exposes nothing (ADR 0021 still holds).
// oxlint-disable-next-line no-restricted-imports
import { query } from "./_generated/server";
import { v } from "convex/values";
import type { Doc } from "./_generated/dataModel";

/**
 * The user of a session that has not expired, or null: what better-auth's
 * `safeGetAuthUser` reads in two calls into the component, in one. Every
 * public function asks (ADR 0044), and each call costs about what a short
 * query does.
 */
export const userOfSession = query({
  args: { sessionId: v.string(), userId: v.string() },
  handler: async (ctx, { sessionId, userId }): Promise<Doc<"user"> | null> => {
    const sessionDocId = ctx.db.normalizeId("session", sessionId);
    const userDocId = ctx.db.normalizeId("user", userId);
    if (!sessionDocId || !userDocId) return null;
    const session = await ctx.db.get(sessionDocId);
    if (!session || session.expiresAt <= Date.now()) return null;
    return await ctx.db.get(userDocId);
  },
});
