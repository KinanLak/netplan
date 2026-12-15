// The only builders public Convex functions may use (ADR 0021). Each one
// loads the signed-in user through better-auth, which checks the session in
// the database, and refuses callers below the required role. The raw
// `query`, `mutation` and `action` builders are banned elsewhere by lint.
// oxlint-disable-next-line no-restricted-imports
import { action, mutation, query } from "../_generated/server";
import type { ActionCtx, QueryCtx } from "../_generated/server";
import { ConvexError } from "convex/values";
import {
  customAction,
  customCtx,
  customMutation,
  customQuery,
} from "convex-helpers/server/customFunctions";
import { components, internal } from "../_generated/api";
import { isHandoverPending } from "../keycloakHandovers";
import { hasRole, roleOf } from "./roles";
import type { Role } from "./roles";

export type SignedInUser = {
  id: string;
  name: string;
  email: string;
  username: string | null;
  role: Role;
};

export type AuthErrorCode = "unauthenticated" | "forbidden";

/** Why a caller with a token has no session, for the sign-in page. */
export type SessionLostReason = "expired" | "disabled";

export async function getSignedInUser(
  ctx: QueryCtx | ActionCtx,
): Promise<SignedInUser | null> {
  // Every public function runs this first, and each call into a component
  // or another function costs about what a short query does (ADR 0044):
  // one call reads the session and its user, the handover is read here.
  const identity = await ctx.auth.getUserIdentity();
  if (!identity || typeof identity.sessionId !== "string") return null;
  const doc = await ctx.runQuery(components.betterAuth.session.userOfSession, {
    sessionId: identity.sessionId,
    userId: identity.subject,
  });
  if (!doc || doc.banned === true) return null;
  // An account waiting for Keycloak has no session left; one opened by a
  // password sign-in that was already checking its hash at the handover
  // must not work either (ADR 0036).
  const isPending =
    "db" in ctx
      ? await isHandoverPending(ctx, doc._id)
      : await ctx.runQuery(internal.keycloakHandovers.isPending, {
          userId: doc._id,
        });
  if (isPending) return null;
  return {
    id: doc._id,
    name: doc.name,
    email: doc.email,
    username: doc.username ?? null,
    role: roleOf(doc.role),
  };
}

// A disabled account loses its sessions with its ban; anything else that
// ends a session (expiry, signing out elsewhere, a password reset) reads as
// expired.
async function sessionLostReason(
  ctx: QueryCtx | ActionCtx,
): Promise<SessionLostReason> {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) return "expired";
  const user = (await ctx.runQuery(components.betterAuth.adapter.findOne, {
    model: "user",
    where: [{ field: "_id", value: identity.subject }],
  })) as { banned?: boolean | null } | null;
  return user?.banned === true ? "disabled" : "expired";
}

async function requireRole(
  ctx: QueryCtx | ActionCtx,
  required: Role,
): Promise<SignedInUser> {
  const user = await getSignedInUser(ctx);
  if (!user) {
    throw new ConvexError({
      code: "unauthenticated" satisfies AuthErrorCode,
      reason: await sessionLostReason(ctx),
    });
  }
  if (!hasRole(user.role, required)) {
    throw new ConvexError({ code: "forbidden" satisfies AuthErrorCode });
  }
  return user;
}

const withRole = (required: Role) =>
  customCtx(async (ctx: QueryCtx | ActionCtx) => ({
    user: await requireRole(ctx, required),
  }));

/**
 * Records the role a builder requires on each function it builds, so a test
 * can check every public function against the policy table.
 */
function requiring<Builder>(role: Role, builder: Builder): Builder {
  const build = builder as unknown as (definition: unknown) => object;
  const tagged = (definition: unknown) =>
    Object.assign(build(definition), { requiredRole: role });
  return tagged as unknown as Builder;
}

/** Any signed-in user: every role can read (ADR 0004). */
export const readerQuery = requiring(
  "reader",
  customQuery(query, withRole("reader")),
);
export const readerMutation = requiring(
  "reader",
  customMutation(mutation, withRole("reader")),
);

/** Éditeur and Admin: maps, devices, cables, manual refresh, history. */
export const editorQuery = requiring(
  "editor",
  customQuery(query, withRole("editor")),
);
export const editorMutation = requiring(
  "editor",
  customMutation(mutation, withRole("editor")),
);
export const editorAction = requiring(
  "editor",
  customAction(action, withRole("editor")),
);

/** Admin: users, sites, integrations. */
export const adminQuery = requiring(
  "admin",
  customQuery(query, withRole("admin")),
);
export const adminMutation = requiring(
  "admin",
  customMutation(mutation, withRole("admin")),
);
export const adminAction = requiring(
  "admin",
  customAction(action, withRole("admin")),
);
