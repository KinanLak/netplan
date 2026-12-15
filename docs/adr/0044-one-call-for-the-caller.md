---
status: accepted
date: 2026-12-14
title: Every public function finds its caller in one call into the auth component, and reads a Keycloak handover itself
---

# Every public function finds its caller in one call into the auth component, and reads a Keycloak handover itself

The role builders (ADR 0021) load the signed-in user before every public
function. They did it in three calls made one after the other: better-auth's
`safeGetAuthUser` read the session, then the user, each a call into the
better-auth component, then `keycloakHandovers.isPending` ran as another
query (ADR 0036). On the self-hosted backend each such call costs about what
a short query does, 15 to 25 ms, and calls made in parallel from one
function run one after the other. So any query cost at least 70 ms before
reading its own data, and the map page runs about fifteen.

## Decision

- `betterAuth/session.ts` (`userOfSession`) reads the session and its user
  in one call: the user of a session that has not expired, or null, as
  `safeGetAuthUser` answered.
- A query or a mutation reads the account's handover from its own database;
  only an action, which has none, still calls `keycloakHandovers.isPending`.

Measured on the map page of a floor of 972 devices (production build, five
first loads of a new session, median execution time):

|                                          | Before      | After       |
| ---------------------------------------- | ----------- | ----------- |
| A short query (revision, labels, calque) | 77 to 86 ms | 18 to 34 ms |
| `presences:list`                         | 66 ms       | 9 ms        |
| `getFloorCables`                         | 673 ms      | 433 ms      |
| `getFloorPorts`                          | 564 ms      | 348 ms      |
| The page's queries together              | 3.3 s       | 2.2 s       |

## Consequences

- The session check is ours: a change in how better-auth decides that a
  session is live (`safeGetAuthUser` in `@convex-dev/better-auth`) is copied
  into `userOfSession`. The authorization tests cover an expired session, a
  disabled account and a pending handover.
- A function of the component is reached only through the app, so the raw
  `query` builder there exposes nothing to a client.
