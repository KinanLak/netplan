---
status: accepted
date: 2026-12-15
title: A collection cycle decides in one transaction and writes what it decided in pages
---

# A collection cycle decides in one transaction and writes what it decided in pages

The LibreNMS step wrote everything a cycle saw in one mutation,
`recordSightings`, and looked each MAC's device up on its own: one read of
`deviceMacs`, one of `devices`. A transaction takes at most 4,096 reads, and
a write to an existing document counts as one, so on a site of about 2,000
MACs the cycle failed outright, every five minutes, and no status, place or
history moved again. Placing a device next to its socket also read the
socket's whole floor, and a first cycle places every device NetBox brought in
with no place: on a site of 3,000 pcs, 1,500 placements in one transaction.
The minute cron expired every site's stale reads in one transaction too,
rewriting a status per device and the facts of every port.

- `recordSightings` decides: it reads the site's sightings, its MACs
  (`deviceMacs`) and its pcs and endpoints (`devices.by_site_type`) as one
  range each, and the ports of the switches read. It writes only the cycle's
  switch reads and the switches' statuses. Everything else it decided, the
  sightings' rows, the ports' facts, and for each device a place next to a
  socket, where it was located for its history, a status and its presence
  event, it stores as pages in `cycleSettlements`, each holding at most
  2,000 reads' worth of writes (a placement counts 100).
- `applyPage` writes a page and deletes it, in a transaction of its own. A
  page decided from a LibreNMS the site no longer reads, or by a cycle for
  a site since archived, is dropped (an archived site's statuses still
  expire, ADR 0033); releasing LibreNMS or deleting the site drops them
  all. A decision something overtook is left: a device placed, unplaced or
  moved since stays where it is and is not located at the socket it was not
  moved to, a device changed since keeps a cycle's status until the next
  cycle (an expiry's applies regardless: nothing would expire it again),
  and a row or port gone since is not brought back. A page whose own code
  fails would fail every time: it is logged and dropped rather than left to
  hold up the site; one the backend refuses waits for the next drain.
- The cycle's action applies the pages an earlier cycle left before it
  decides, since it decides from the rows they write; while the write rate
  still refuses one, the step stops there and reports it. Then it applies
  its own once the history snapshot is written. The counts the step reports (placed, online,
  offline) are what its pages applied.
- The minute cron schedules one `collection.expireSite` per site with a
  stale read, which decides the same way; an action, `drainSettlements`,
  applies its pages. Expiry waits while a cycle runs or pages wait, since
  they may still rewrite what it reads, and a cycle due that minute starts
  at the next, once the expiry's pages are applied. A site with pages left
  and no cycle running gets a drain from the cron.
- A write the deployment refuses for its write rate (a self-hosted backend
  takes 4 MiB a second) is tried again after a pause, up to six times
  (`paced`); a refused mutation changed nothing. Pages still refused wait
  for the next minute's drain.
- Placing next to a socket reads only within the search's reach of it, as
  a map operation does (ADR 0047). `releaseLibreNMS` and both unknown MAC
  lists read the site's MACs as one range.

## Consequences

- On a site of 3,000 pcs and 500 unknown MACs, the first cycle places 1,500
  pcs and brings 3,000 online in about 23 s: `recordSightings` takes 0.9 s
  and reads 9,300 documents, then 99 pages of under 0.3 s each. A cycle that
  changes nothing decides in 1.2 s (12,700 documents) and writes its rows in
  4 pages; expiring the site's reads decides in 1.9 s.
- A decision reads about four documents per pc, so the limit of 32,000
  documents comes at about 7,000 pcs on a site rather than 2,000 MACs.
- What the network saw lands in two steps: the rows and statuses settle a
  fraction of a second after the decision on a usual cycle, and over about
  twenty seconds on a first one. Pages an action did not reach wait for the
  next cycle or the next minute's cron.
- Releasing LibreNMS still clears the site's sightings and statuses in one
  transaction, so on a site past about 2,000 MACs it is refused.
