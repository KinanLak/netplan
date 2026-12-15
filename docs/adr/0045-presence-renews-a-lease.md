---
status: accepted
date: 2026-12-14
title: A page's heartbeat renews a lease the presence list does not read, and the server drops a page whose lease ran out
---

# A page's heartbeat renews a lease the presence list does not read, and the server drops a page whose lease ran out

Every open page sent a heartbeat every 2 seconds, and each one rewrote the
page's `presences` row with its time. `presences.list` reads every row, so
each heartbeat woke that query for every signed-in page and sent it the
whole list again: with 10 pages open, about 470 list updates a minute,
and heartbeats of the same user conflicting with each other. The client
then dropped rows whose heartbeat was older than 5 seconds against its own
clock, ticking every second.

- A page's presence (`pagePresences`) holds who, which floor and when the
  page was last active. It is written when the page arrives, changes floor,
  is brought back to view or its user's name changes, never at a plain
  heartbeat.
- The heartbeat, every 5 seconds, renews the page's lease
  (`presenceLeases`), which no query reads. A lease lasts three heartbeats,
  15 seconds.
- Each page has one scheduled `presences.expire`. When it runs before the
  lease ends, it comes back at the lease's new end; otherwise it removes
  the page and its lease. `pagehide` still removes a closed page at once;
  a page that crashed or went to sleep goes within 15 seconds.
- A page whose lease ran out comes back with its next heartbeat, which
  says whether the page is on screen: on screen, it counts as active now;
  otherwise, as a throttled background tab, it ranks behind every page its
  user was active on.
- The client shows `presences.list` as it is: one entry per user, the page
  they were active on last, and this page's own entry injected locally. It
  keeps no clock for presence.
- The table changes name from `presences` to `pagePresences`: rows written
  before the change have no lease and would never expire.

## Consequences

- A heartbeat wakes no subscriber; the list changes only when a page opens,
  closes, changes floor or comes back to view.
- A page that stops without `pagehide` stays listed up to 15 seconds instead
  of 5.
- Old `presences` rows stay in the database, unread.
