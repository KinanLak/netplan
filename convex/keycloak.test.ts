import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  setSystemTime,
} from "bun:test";
import * as native from "undici";
import { api, components, internal } from "./_generated/api";
import { createSignedInUser } from "./_test/auth.setup";
import type { TestBackend } from "./_test/auth.setup";
import {
  SITE,
  outbox,
  post,
  tokenFromLink,
  withMail,
  withMailRelay,
} from "./_test/mail.setup";
import {
  keycloakRoleNames,
  readKeycloakConfig,
  refreshKeycloakTokens,
  roleFromKeycloak,
} from "./lib/keycloak";
import { stubFetch } from "./_test/fetch";

const ISSUER = "http://keycloak.test/realms/netplan";
const KEYCLOAK_ENV = {
  KEYCLOAK_ISSUER: ISSUER,
  KEYCLOAK_CLIENT_ID: "netplan",
  KEYCLOAK_CLIENT_SECRET: "test-client-secret", // gitleaks:allow
};

withMailRelay();

const jwt = (claims: Record<string, unknown>) =>
  [{ alg: "none" }, claims]
    .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
    .join(".") + ".signature";

// The Keycloak the next callback talks to: its discovery document, and a
// token endpoint that answers with the profile and realm roles below.
type Login = {
  sub: string;
  email: string;
  name: string;
  roles: Array<string>;
  groups?: Array<string>;
  emailVerified?: boolean;
};
let nextLogin: Login = { sub: "", email: "", name: "", roles: [] };
// What the token endpoint answers to a refresh token: the roles Keycloak
// now gives, or a refusal, or no answer at all.
let nextRefresh: Array<string> | "invalid_grant" | "down" = [];
// The scopes Keycloak grants: without the offline one, a client that does
// not offer it gives an ordinary refresh token.
let grantedScope = "openid profile email offline_access";
const refreshTokensSeen: Array<string | null> = [];

const tokensFor = ({
  sub,
  email,
  name,
  roles,
  groups,
  emailVerified = true,
}: Login) =>
  Response.json({
    token_type: "Bearer",
    expires_in: 300,
    refresh_expires_in: 0,
    scope: grantedScope,
    refresh_token: `offline-${sub}-${roles.join("+")}`,
    access_token: jwt({ sub, realm_access: { roles }, groups }),
    id_token: jwt({ sub, email, email_verified: emailVerified, name }),
  });
const realFetch = globalThis.fetch;
// The test DOM's Request and Response drop Cookie and Set-Cookie as a
// browser's do; the OAuth state round trip needs the server's own.
const domClasses = {
  Request: globalThis.Request,
  Response: globalThis.Response,
  Headers: globalThis.Headers,
};
beforeAll(() => {
  Object.assign(process.env, KEYCLOAK_ENV);
  Object.assign(globalThis, {
    Request: native.Request,
    Response: native.Response,
    Headers: native.Headers,
  });
  globalThis.fetch = Object.assign(
    (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === `${ISSUER}/.well-known/openid-configuration`) {
        return Promise.resolve(
          Response.json({
            issuer: ISSUER,
            authorization_endpoint: `${ISSUER}/protocol/openid-connect/auth`,
            token_endpoint: `${ISSUER}/protocol/openid-connect/token`,
            userinfo_endpoint: `${ISSUER}/protocol/openid-connect/userinfo`,
            end_session_endpoint: `${ISSUER}/protocol/openid-connect/logout`,
          }),
        );
      }
      if (url === `${ISSUER}/protocol/openid-connect/token`) {
        const form = new URLSearchParams(String(init?.body ?? ""));
        if (form.get("grant_type") !== "refresh_token") {
          return Promise.resolve(tokensFor(nextLogin));
        }
        refreshTokensSeen.push(form.get("refresh_token"));
        if (nextRefresh === "down") {
          return Promise.reject(new TypeError("fetch failed"));
        }
        if (nextRefresh === "invalid_grant") {
          return Promise.resolve(
            Response.json(
              {
                error: "invalid_grant",
                error_description: "Session not active",
              },
              { status: 400 },
            ),
          );
        }
        return Promise.resolve(tokensFor({ ...nextLogin, roles: nextRefresh }));
      }
      return realFetch(input, init);
    },
    realFetch,
  );
});
afterEach(() => {
  setSystemTime();
});
afterAll(() => {
  globalThis.fetch = realFetch;
  Object.assign(globalThis, domClasses);
  for (const key of Object.keys(KEYCLOAK_ENV)) delete process.env[key];
});

/**
 * Signs in through Keycloak as the login page does; answers the redirect and
 * the session cookie it sets.
 */
async function keycloakLogin(t: TestBackend, login: Login) {
  nextLogin = login;
  const start = await post(t, "/sign-in/social", {
    provider: "keycloak",
    callbackURL: "/",
    errorCallbackURL: "/login",
  });
  const { url } = (await start.json()) as { url: string };
  const state = new URL(url).searchParams.get("state") ?? "";
  const callback = await t.fetch(
    `/api/auth/callback/keycloak?${new URLSearchParams({ code: "code", state, iss: ISSUER })}`,
    { headers: { cookie: cookieOf(start) }, redirect: "manual" },
  );
  return {
    location: callback.headers.get("location") ?? "",
    cookie: cookieOf(callback),
  };
}

const cookieOf = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");

const userByEmail = (t: TestBackend, email: string) =>
  t.run(
    async (ctx) =>
      (await ctx.runQuery(components.betterAuth.adapter.findOne, {
        model: "user",
        where: [{ field: "email", value: email }],
      })) as { _id: string; role: string; name: string } | null,
  );

async function asAdmin(t: TestBackend) {
  const admin = await createSignedInUser(t, "admin");
  return t.withIdentity(admin.identity);
}

const camille = {
  sub: "kc-camille",
  email: "camille@example.test",
  name: "Camille Keycloak",
};

describe("Keycloak sign-in", () => {
  it("lets an unknown user in as Lecteur and re-reads the mapped role at each login", async () => {
    const t = withMail();
    const admin = await asAdmin(t);

    expect(
      (await keycloakLogin(t, { ...camille, roles: ["netplan-editor"] }))
        .location,
    ).toBe("/");
    const created = await userByEmail(t, camille.email);
    expect(created).toMatchObject({ name: "Camille Keycloak", role: "reader" });
    const rows = await admin.query(api.users.list, {});
    expect(rows.find((row) => row.id === created?._id)?.kind).toBe("sso");

    await admin.mutation(api.authSettings.setKeycloakRoleMapping, {
      editorRole: "netplan-editor",
      adminRole: "netplan-admin",
      acceptGroups: false,
    });
    await keycloakLogin(t, { ...camille, roles: ["netplan-editor"] });
    expect((await userByEmail(t, camille.email))?.role).toBe("editor");
    await keycloakLogin(t, {
      ...camille,
      roles: ["netplan-editor", "netplan-admin"],
    });
    expect((await userByEmail(t, camille.email))?.role).toBe("admin");
    await keycloakLogin(t, { ...camille, roles: [] });
    expect((await userByEmail(t, camille.email))?.role).toBe("reader");
  });

  it("counts a group named like a role only when the admin accepts groups", async () => {
    const t = withMail();
    const admin = await asAdmin(t);
    const mapping = {
      editorRole: "netplan-editor",
      adminRole: "netplan-admin",
    };
    const inAdminGroup = { ...camille, roles: [], groups: ["/netplan-admin"] };

    await admin.mutation(api.authSettings.setKeycloakRoleMapping, {
      ...mapping,
      acceptGroups: false,
    });
    await keycloakLogin(t, inAdminGroup);
    expect((await userByEmail(t, camille.email))?.role).toBe("reader");

    await admin.mutation(api.authSettings.setKeycloakRoleMapping, {
      ...mapping,
      acceptGroups: true,
    });
    await keycloakLogin(t, inAdminGroup);
    expect((await userByEmail(t, camille.email))?.role).toBe("admin");
  });

  it("refuses a login whose email a local account uses", async () => {
    const t = withMail();
    const local = await createSignedInUser(t, "editor");
    const email = (
      (await t.run((ctx) =>
        ctx.runQuery(components.betterAuth.adapter.findOne, {
          model: "user",
          where: [{ field: "_id", value: local.userId }],
        }),
      )) as { email: string }
    ).email;

    const { location } = await keycloakLogin(t, {
      ...camille,
      email,
      roles: [],
    });
    expect(new URL(location, SITE).searchParams.get("error")).toBe(
      "ACCOUNT_NOT_LINKED",
    );
    const accounts = await t.run((ctx) =>
      ctx.runQuery(components.betterAuth.adapter.findMany, {
        model: "account",
        where: [{ field: "providerId", value: "keycloak" }],
        paginationOpts: { cursor: null, numItems: 10 },
      }),
    );
    expect(accounts.page).toEqual([]);
  });

  it("refuses a disabled Keycloak user", async () => {
    const t = withMail();
    const admin = await asAdmin(t);
    await keycloakLogin(t, { ...camille, roles: [] });
    const user = await userByEmail(t, camille.email);
    await admin.mutation(api.users.setDisabled, {
      userId: user?._id ?? "",
      disabled: true,
    });

    const { location } = await keycloakLogin(t, { ...camille, roles: [] });
    expect(new URL(location, SITE).searchParams.get("error")).toBe(
      "BANNED_USER",
    );
  });

  it("tells the login page Keycloak is on, and offers no linking route", async () => {
    const t = withMail();
    const options = await t.fetch("/api/auth/sign-in-options");
    expect(await options.json()).toEqual({ keycloak: true });
    // Signed in, as linking requires: a local account linking a Keycloak
    // identity would keep its role at password logins.
    const { cookie } = await keycloakLogin(t, { ...camille, roles: [] });
    const response = await t.fetch("/api/auth/link-social", {
      method: "POST",
      headers: { "content-type": "application/json", origin: SITE, cookie },
      body: JSON.stringify({ provider: "keycloak", callbackURL: "/" }),
    });
    expect(response.status).toBe(404);
  });

  it("sends a login cancelled in Keycloak back to the login page", async () => {
    const t = withMail();
    const start = await post(t, "/sign-in/social", {
      provider: "keycloak",
      callbackURL: "/",
      errorCallbackURL: "/login",
    });
    const { url } = (await start.json()) as { url: string };
    const state = new URL(url).searchParams.get("state") ?? "";
    const callback = await t.fetch(
      `/api/auth/callback/keycloak?${new URLSearchParams({ error: "access_denied", state, iss: ISSUER })}`,
      { headers: { cookie: cookieOf(start) }, redirect: "manual" },
    );
    expect(callback.headers.get("location")).toStartWith(
      "/login?error=access_denied",
    );
    // Without its state, better-auth cannot tell where the login began.
    const lost = await t.fetch(
      "/api/auth/callback/keycloak?error=access_denied",
      { redirect: "manual" },
    );
    expect(lost.headers.get("location")).toStartWith(
      `${SITE}/login?error=state_not_found`,
    );
  });

  it("signs out of NetPlan only, leaving the Keycloak session", async () => {
    const t = withMail();
    const { cookie } = await keycloakLogin(t, { ...camille, roles: [] });
    const signOut = await t.fetch("/api/auth/sign-out", {
      method: "POST",
      headers: { "content-type": "application/json", origin: SITE, cookie },
      body: "{}",
    });
    expect(signOut.status).toBe(200);
    expect(JSON.stringify(await signOut.json())).not.toContain(ISSUER);
    expect(await sessionOf(t, cookie)).toBeNull();
  });

  it("is off without a client secret", async () => {
    const t = withMail();
    delete process.env.KEYCLOAK_CLIENT_SECRET;
    try {
      const options = await t.fetch("/api/auth/sign-in-options");
      expect(await options.json()).toEqual({ keycloak: false });
      const start = await post(t, "/sign-in/social", {
        provider: "keycloak",
        callbackURL: "/",
      });
      expect(start.ok).toBe(false);
    } finally {
      Object.assign(process.env, KEYCLOAK_ENV);
    }
  });
});

const HOUR = 60 * 60 * 1000;

const sessionOf = async (t: TestBackend, cookie: string) =>
  (await (
    await t.fetch("/api/auth/get-session", {
      headers: { cookie, origin: SITE },
    })
  ).json()) as { user: { role: string } } | null;

describe("Keycloak role refresh", () => {
  async function signedInEditor(t: TestBackend) {
    const admin = await asAdmin(t);
    await admin.mutation(api.authSettings.setKeycloakRoleMapping, {
      editorRole: "netplan-editor",
      adminRole: "netplan-admin",
      acceptGroups: false,
    });
    const start = Date.now();
    setSystemTime(start);
    const { cookie } = await keycloakLogin(t, {
      ...camille,
      roles: ["netplan-editor"],
    });
    expect((await userByEmail(t, camille.email))?.role).toBe("editor");
    /** Uses the session an hour later, which extends it. */
    const useAnHourLater = async () => {
      setSystemTime(start + HOUR + 60_000);
      const session = await sessionOf(t, cookie);
      await t.finishAllScheduledFunctions(() => {});
      return session;
    };
    return { admin, cookie, useAnHourLater };
  }

  it("asks for an offline token, so the hourly refresh outlives Keycloak's idle session", async () => {
    const t = withMail();
    nextLogin = { ...camille, roles: [] };
    const start = await post(t, "/sign-in/social", {
      provider: "keycloak",
      callbackURL: "/",
    });
    const { url } = (await start.json()) as { url: string };
    expect(new URL(url).searchParams.get("scope")?.split(" ")).toContain(
      "offline_access",
    );
  });

  it("reads the role again with the stored refresh token when the session is extended", async () => {
    const t = withMail();
    const { cookie, useAnHourLater } = await signedInEditor(t);
    nextRefresh = ["netplan-editor", "netplan-admin"];
    refreshTokensSeen.length = 0;

    expect(await useAnHourLater()).not.toBeNull();
    expect(refreshTokensSeen).toEqual([
      `offline-${camille.sub}-netplan-editor`,
    ]);
    expect((await userByEmail(t, camille.email))?.role).toBe("admin");

    // Taken away in Keycloak, taken away here at the next refresh.
    nextRefresh = [];
    setSystemTime(Date.now() + 2 * HOUR);
    await sessionOf(t, cookie);
    await t.finishAllScheduledFunctions(() => {});
    expect((await userByEmail(t, camille.email))?.role).toBe("reader");
  });

  it("ends every session of a user Keycloak no longer vouches for", async () => {
    const t = withMail();
    const { cookie, useAnHourLater } = await signedInEditor(t);
    nextRefresh = "invalid_grant";

    await useAnHourLater();
    expect(await sessionOf(t, cookie)).toBeNull();
    // Disabled in Netplan it is not: Keycloak decides at the next sign-in.
    nextRefresh = [];
    expect(
      (await keycloakLogin(t, { ...camille, roles: ["netplan-editor"] }))
        .location,
    ).toBe("/");
  });

  it("never ends a login over an ordinary refresh token, which dies with Keycloak's idle session", async () => {
    const t = withMail();
    grantedScope = "openid profile email";
    try {
      const { cookie, useAnHourLater } = await signedInEditor(t);
      nextRefresh = "invalid_grant";
      await useAnHourLater();
      expect(await sessionOf(t, cookie)).not.toBeNull();
    } finally {
      grantedScope = "openid profile email offline_access";
    }
  });

  it("lets an answer that a newer login overtook change nothing", async () => {
    const t = withMail();
    const { cookie } = await signedInEditor(t);
    const overtaken = `offline-${camille.sub}-netplan-editor`;
    // A new login while the refresh waited for Keycloak: Lecteur now.
    await keycloakLogin(t, { ...camille, roles: [] });
    const userId = (await userByEmail(t, camille.email))?._id ?? "";

    await t.mutation(internal.keycloakRoles.apply, {
      userId,
      clientId: "netplan",
      claimedRefreshToken: overtaken,
      outcome: {
        kind: "tokens",
        accessToken: jwt({ realm_access: { roles: ["netplan-admin"] } }),
        refreshToken: "stale",
        idToken: null,
        accessTokenExpiresAt: null,
        refreshTokenExpiresAt: null,
      },
    });
    expect((await userByEmail(t, camille.email))?.role).toBe("reader");

    await t.mutation(internal.keycloakRoles.apply, {
      userId,
      clientId: "netplan",
      claimedRefreshToken: overtaken,
      outcome: { kind: "revoked" },
    });
    expect(await sessionOf(t, cookie)).not.toBeNull();
  });

  it("offers no route that refreshes Keycloak's tokens without the role", async () => {
    const t = withMail();
    const { cookie } = await signedInEditor(t);
    for (const path of ["/get-access-token", "/refresh-token"]) {
      const response = await t.fetch(`/api/auth${path}`, {
        method: "POST",
        headers: { cookie, origin: SITE, "content-type": "application/json" },
        body: JSON.stringify({ providerId: "keycloak" }),
      });
      expect(response.status).toBe(404);
    }
    const info = await t.fetch("/api/auth/account-info?providerId=keycloak", {
      headers: { cookie, origin: SITE },
    });
    expect(info.status).toBe(404);
  });

  it("is not held back by better-auth writing the account", async () => {
    const t = withMail();
    const { useAnHourLater } = await signedInEditor(t);
    nextRefresh = ["netplan-admin"];
    refreshTokensSeen.length = 0;
    const userId = (await userByEmail(t, camille.email))?._id ?? "";
    setSystemTime(Date.now() + HOUR + 60_000);
    // Any token refresh better-auth makes writes the account row.
    await t.run((ctx) =>
      ctx.runMutation(components.betterAuth.adapter.updateOne, {
        input: {
          model: "account",
          where: [
            { field: "userId", value: userId },
            { field: "providerId", value: "keycloak" },
          ],
          update: { updatedAt: Date.now() },
        },
      }),
    );
    await useAnHourLater();
    expect(refreshTokensSeen).toHaveLength(1);
    expect((await userByEmail(t, camille.email))?.role).toBe("admin");
  });

  it("changes nothing while Keycloak does not answer", async () => {
    const t = withMail();
    const { cookie, useAnHourLater } = await signedInEditor(t);
    nextRefresh = "down";

    expect(await useAnHourLater()).not.toBeNull();
    expect(await sessionOf(t, cookie)).not.toBeNull();
    expect((await userByEmail(t, camille.email))?.role).toBe("editor");
  });
});

describe("signing a user out everywhere", () => {
  it("ends their sessions without disabling them, and the next Keycloak sign-in reads the role", async () => {
    const t = withMail();
    const admin = await asAdmin(t);
    await admin.mutation(api.authSettings.setKeycloakRoleMapping, {
      editorRole: "netplan-editor",
      adminRole: null,
      acceptGroups: false,
    });
    const { cookie } = await keycloakLogin(t, {
      ...camille,
      roles: ["netplan-editor"],
    });
    await keycloakLogin(t, { ...camille, roles: ["netplan-editor"] });
    const user = await userByEmail(t, camille.email);
    const userId = user?._id ?? "";

    expect(await admin.mutation(api.users.signOutEverywhere, { userId })).toBe(
      2,
    );
    expect(await sessionOf(t, cookie)).toBeNull();
    const row = (await admin.query(api.users.list, {})).find(
      (candidate) => candidate.id === userId,
    );
    expect(row?.disabled).toBe(false);

    await keycloakLogin(t, { ...camille, roles: [] });
    expect((await userByEmail(t, camille.email))?.role).toBe("reader");
    expect(await admin.mutation(api.users.signOutEverywhere, { userId })).toBe(
      1,
    );
  });

  it("is not for the admin's own account", async () => {
    const t = withMail();
    const admin = await createSignedInUser(t, "admin");
    await expect(
      t
        .withIdentity(admin.identity)
        .mutation(api.users.signOutEverywhere, { userId: admin.userId }),
    ).rejects.toThrow("Se déconnecter");
  });
});

describe("handing a local account to Keycloak", () => {
  const PASSWORD = "first-password-1"; // gitleaks:allow
  const lou = {
    sub: "kc-lou",
    email: "lou@example.test",
    name: "Lou Keycloak",
  };
  const errorOf = (location: string) =>
    new URL(location, SITE).searchParams.get("error");

  async function localAccount(t: TestBackend) {
    await t.action(internal.bootstrap.ensureFirstAdmin, {
      email: lou.email,
      password: PASSWORD,
      name: "Lou Local",
    });
    const admin = await asAdmin(t);
    const userId = (await userByEmail(t, lou.email))?._id ?? "";
    const signIn = () =>
      post(t, "/sign-in/email", { email: lou.email, password: PASSWORD });
    const kind = async () =>
      (await admin.query(api.users.list, {})).find((row) => row.id === userId)
        ?.kind;
    return { admin, userId, signIn, kind };
  }

  it("takes the password away and attaches the next Keycloak sign-in to the same account", async () => {
    const t = withMail();
    const { admin, userId, signIn, kind } = await localAccount(t);
    const signedIn = await signIn();
    expect(signedIn.status).toBe(200);
    expect(
      errorOf((await keycloakLogin(t, { ...lou, roles: [] })).location),
    ).toBe("ACCOUNT_NOT_LINKED");

    await admin.mutation(api.users.handOverToKeycloak, { userId });
    expect(await kind()).toBe("awaiting-keycloak");
    // Typing the address into one's own Keycloak profile is not enough.
    expect(
      errorOf(
        (await keycloakLogin(t, { ...lou, roles: [], emailVerified: false }))
          .location,
      ),
    ).toBe("account_not_linked");
    expect(await kind()).toBe("awaiting-keycloak");
    expect(await sessionOf(t, cookieOf(signedIn))).toBeNull();
    expect((await signIn()).status).toBe(401);
    // No forgotten-password mail gives it a password back.
    await post(t, "/request-password-reset", {
      email: lou.email,
      redirectTo: "/reset-password",
    });
    await t.finishAllScheduledFunctions(() => {});
    expect(await outbox(t)).toEqual([]);

    expect((await keycloakLogin(t, { ...lou, roles: [] })).location).toBe("/");
    const user = await userByEmail(t, lou.email);
    // The same user, its name kept, its role now Keycloak's.
    expect(user).toMatchObject({
      _id: userId,
      name: "Lou Local",
      role: "reader",
    });
    expect(await kind()).toBe("sso");
    expect(
      await t.query(internal.keycloakHandovers.isPending, { userId }),
    ).toBe(false);
  });

  it("leaves an invitation never used refusing Keycloak, as implicit linking stays off", async () => {
    const t = withMail();
    const admin = await asAdmin(t);
    await admin.action(api.users.invite, {
      name: "Invitée",
      email: lou.email,
      role: "editor",
    });
    expect(
      errorOf((await keycloakLogin(t, { ...lou, roles: [] })).location),
    ).toBe("ACCOUNT_NOT_LINKED");
  });

  it("can be cancelled before it completes, leaving a used account to invite again", async () => {
    const t = withMail();
    const { admin, userId, signIn, kind } = await localAccount(t);
    await signIn();
    await admin.mutation(api.users.handOverToKeycloak, { userId });
    await admin.mutation(api.users.cancelHandover, { userId });

    expect(await kind()).toBe("invited");
    expect(
      errorOf((await keycloakLogin(t, { ...lou, roles: [] })).location),
    ).toBe("ACCOUNT_NOT_LINKED");
    // It was used, so it is not deleted like a mistaken invitation.
    await expect(
      admin.mutation(api.users.cancelInvitation, { userId }),
    ).rejects.toThrow("déjà servi");
  });

  // The handover runs while a request is between its read and its write:
  // the state it leaves is set directly here.
  it("lets no password or session in that was already on its way at the handover", async () => {
    const t = withMail();
    const { userId, signIn } = await localAccount(t);
    await post(t, "/request-password-reset", {
      email: lou.email,
      redirectTo: "/reset-password",
    });
    await t.finishAllScheduledFunctions(() => {});
    const [mail] = await outbox(t);
    const { token } = await tokenFromLink(t, mail);
    // A session a sign-in opened while the handover committed.
    expect((await signIn()).status).toBe(200);
    const [session] = (
      await t.run((ctx) =>
        ctx.runQuery(components.betterAuth.adapter.findMany, {
          model: "session",
          where: [{ field: "userId", value: userId }],
          paginationOpts: { numItems: 10, cursor: null },
        }),
      )
    ).page as Array<{ _id: string }>;
    await t.mutation(internal.keycloakHandovers.start, { userId });
    await expect(
      t
        .withIdentity({ subject: userId, sessionId: session._id })
        .query(api.users.me, {}),
    ).rejects.toThrow("unauthenticated");

    // A sign-in whose password was checked before the credential went.
    expect((await signIn()).status).toBe(403);

    // A reset whose token was read before the handover deleted it.
    await t.run((ctx) =>
      ctx.runMutation(components.betterAuth.adapter.deleteMany, {
        input: {
          model: "account",
          where: [{ field: "userId", value: userId }],
        },
        paginationOpts: { numItems: 10, cursor: null },
      }),
    );
    expect(
      (
        await post(t, "/reset-password", {
          token,
          newPassword: "new-password-2",
        })
      ).ok,
    ).toBe(false);
    const accounts = await t.run((ctx) =>
      ctx.runQuery(components.betterAuth.adapter.findMany, {
        model: "account",
        where: [{ field: "userId", value: userId }],
        paginationOpts: { numItems: 10, cursor: null },
      }),
    );
    expect(accounts.page).toEqual([]);
  });

  it("clears what slipped in during the wait, whether it completes or is cancelled", async () => {
    const providers = async (t: TestBackend, userId: string) =>
      (
        (
          await t.run((ctx) =>
            ctx.runQuery(components.betterAuth.adapter.findMany, {
              model: "account",
              where: [{ field: "userId", value: userId }],
              paginationOpts: { numItems: 10, cursor: null },
            }),
          )
        ).page as Array<{ providerId: string }>
      ).map((account) => account.providerId);

    for (const ending of ["keycloak", "cancel"] as const) {
      const t = withMail();
      const { admin, userId, signIn } = await localAccount(t);
      // A password session and the password itself, both written after the
      // handover's own cleanup by requests already past their checks.
      const straggler = cookieOf(await signIn());
      await t.mutation(internal.keycloakHandovers.start, { userId });

      if (ending === "keycloak") {
        const { location, cookie } = await keycloakLogin(t, {
          ...lou,
          roles: [],
        });
        expect(location).toBe("/");
        expect(await sessionOf(t, cookie)).not.toBeNull();
        expect(await providers(t, userId)).toEqual(["keycloak"]);
      } else {
        await admin.mutation(api.users.cancelHandover, { userId });
        expect(await providers(t, userId)).toEqual([]);
      }
      expect(await sessionOf(t, straggler)).toBeNull();
    }
  });

  it("never gives a Keycloak account a password, even from a reset begun before", async () => {
    const t = withMail();
    await keycloakLogin(t, { ...camille, roles: [] });
    const userId = (await userByEmail(t, camille.email))?._id ?? "";
    const token = "reset-begun-before-the-handover";
    await t.run((ctx) =>
      ctx.runMutation(components.betterAuth.adapter.create, {
        input: {
          model: "verification",
          data: {
            identifier: `reset-password:${token}`,
            value: userId,
            expiresAt: Date.now() + 60_000,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
        },
      }),
    );
    expect(
      (
        await post(t, "/reset-password", {
          token,
          newPassword: "new-password-2",
        })
      ).ok,
    ).toBe(false);
    const accounts = await t.run((ctx) =>
      ctx.runQuery(components.betterAuth.adapter.findMany, {
        model: "account",
        where: [{ field: "userId", value: userId }],
        paginationOpts: { numItems: 10, cursor: null },
      }),
    );
    expect(
      (accounts.page as Array<{ providerId: string }>).map(
        (account) => account.providerId,
      ),
    ).toEqual(["keycloak"]);
  });

  it("waits for a disabled account to be enabled again", async () => {
    const t = withMail();
    const { admin, userId } = await localAccount(t);
    await admin.mutation(api.users.setDisabled, { userId, disabled: true });
    await expect(
      admin.mutation(api.users.handOverToKeycloak, { userId }),
    ).rejects.toThrow("Réactivez ce compte");
  });

  it("is not for the admin's own account, nor one already on Keycloak", async () => {
    const t = withMail();
    const admin = await createSignedInUser(t, "admin");
    const asIt = t.withIdentity(admin.identity);
    await expect(
      asIt.mutation(api.users.handOverToKeycloak, { userId: admin.userId }),
    ).rejects.toThrow("Un autre administrateur");
    await keycloakLogin(t, { ...camille, roles: [] });
    const sso = (await userByEmail(t, camille.email))?._id ?? "";
    await expect(
      asIt.mutation(api.users.handOverToKeycloak, { userId: sso }),
    ).rejects.toThrow("déjà avec Keycloak");
  });
});

describe("Keycloak role mapping", () => {
  it("shows what to register and keeps blank names as none", async () => {
    const t = withMail();
    const admin = await asAdmin(t);
    await admin.mutation(api.authSettings.setKeycloakRoleMapping, {
      editorRole: " netplan-editor ",
      adminRole: " ",
      acceptGroups: false,
    });
    expect(await admin.query(api.authSettings.keycloak, {})).toEqual({
      issuer: ISSUER,
      clientId: "netplan",
      redirectUri: `${SITE}/api/auth/callback/keycloak`,
      editorRole: "netplan-editor",
      adminRole: null,
      acceptGroups: false,
    });
  });

  it("refuses the same name for both roles", async () => {
    const t = withMail();
    const admin = await asAdmin(t);
    await expect(
      admin.mutation(api.authSettings.setKeycloakRoleMapping, {
        editorRole: "netplan",
        adminRole: "netplan",
        acceptGroups: false,
      }),
    ).rejects.toThrow("deux rôles différents");
  });
});

describe("Keycloak roles", () => {
  const token = (claims: Record<string, unknown>) => ({
    accessToken: jwt(claims),
  });

  it("reads realm and client roles, and groups only when accepted", () => {
    const tokens = {
      accessToken: jwt({
        realm_access: { roles: ["realm-role"] },
        resource_access: {
          netplan: { roles: ["client-role"] },
          other: { roles: ["other-client"] },
        },
      }),
      idToken: jwt({ roles: ["flat-role"], groups: ["/netplan-admins"] }),
    };
    const names = (acceptGroups: boolean) =>
      [...keycloakRoleNames(tokens, "netplan", { acceptGroups })].sort();
    expect(names(false)).toEqual(["client-role", "realm-role"]);
    expect(names(true)).toEqual(
      ["/netplan-admins", "client-role", "netplan-admins", "realm-role"].sort(),
    );
    expect(
      keycloakRoleNames(
        { accessToken: "not-a-jwt", idToken: null },
        "netplan",
        {
          acceptGroups: true,
        },
      ).size,
    ).toBe(0);
  });

  it("lets Admin win and gives Lecteur without a mapped name", () => {
    const mapping = { editorRole: "ed", adminRole: "ad", acceptGroups: false };
    const roleOf = (roles: Array<string>) =>
      roleFromKeycloak(
        keycloakRoleNames(
          token({ realm_access: { roles } }),
          "netplan",
          mapping,
        ),
        mapping,
      );
    expect(roleOf(["ed", "ad"])).toBe("admin");
    expect(roleOf(["ed"])).toBe("editor");
    expect(roleOf(["other"])).toBe("reader");
    expect(
      roleFromKeycloak(new Set(["ad"]), {
        editorRole: null,
        adminRole: null,
        acceptGroups: false,
      }),
    ).toBe("reader");
  });

  it("ends a login only on invalid_grant, never on a client or server fault", async () => {
    const config = {
      issuer: ISSUER,
      clientId: "netplan",
      clientSecret: "test-client-secret", // gitleaks:allow
    };
    const answers = [
      Response.json({ error: "invalid_grant" }, { status: 400 }),
      Response.json({ error: "invalid_client" }, { status: 401 }),
      new Response("Bad gateway", { status: 502 }),
      Response.json({ token_type: "Bearer" }),
    ];
    const kinds: Array<string> = [];
    for (const answer of answers) {
      const fake = stubFetch(answer);
      try {
        kinds.push((await refreshKeycloakTokens(config, "offline")).kind);
      } finally {
        fake.restore();
      }
    }
    expect(kinds).toEqual([
      "revoked",
      "unavailable",
      "unavailable",
      "unavailable",
    ]);
  });

  it("is on only with an issuer, a client id and a secret", () => {
    expect(
      readKeycloakConfig({ ...KEYCLOAK_ENV, KEYCLOAK_ISSUER: `${ISSUER}/` })
        ?.issuer,
    ).toBe(ISSUER);
    expect(
      readKeycloakConfig({ ...KEYCLOAK_ENV, KEYCLOAK_CLIENT_SECRET: " " }),
    ).toBeNull();
  });
});
