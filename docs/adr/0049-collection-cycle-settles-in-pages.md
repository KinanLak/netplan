---
status: accepted
date: 2026-12-15
title: A collection cycle records its sightings in one transaction and settles each device's changes in pages
---

# A collection cycle records its sightings in one transaction and settles each device's changes in pages

The LibreNMS step wrote everything a cycle saw in one mutation,
`recordSightings`, and looked each MAC's device up on its own: one read of
`deviceMacs`, one of `devices`. A transaction takes at most 4,096 reads, so
on a site of about 2,000 MACs the cycle failed outright, every five minutes,
and no status, place or history moved again. Placing a device next to its
socket also read the socket's whole floor, and a first cycle places every
device NetBox brought in with no place: on a site of 3,000 pcs, 1,500
placements in one transaction. The minute cron expired every site's stale
reads in one transaction too, and the unknown MACs list looked each sighting
up the same way.

- `recordSightings` reads the site's MACs (`deviceMacs`) and its pcs and
  endpoints (`devices.by_site_type`) as one range each, then writes the
  sightings, the switch statuses and the port facts as before. What each
  device's sightings change for it, a place next to a socket, where it was
  located for its history, a status and its presence event, it stores as
  pages in `cycleSettlements` (at most 20 placements, or 400 devices, a
  page) instead of writing it.
- The cycle's action, once the history snapshot is written, settles the
  site's pages oldest first, each with `settleSightings`, a transaction of
  its own that checks the cycle still holds the site and deletes the page.
  A page the action did not reach stays for the next cycle, which settles
  it before its own; one read from a LibreNMS the site no longer reads is
  dropped, and releasing LibreNMS or deleting the site drops them all. The
  counts the step reports (placed, online, offline) are what the pages
  applied.
- A page applies a decision only if nothing overtook it since the
  sightings were recorded: a device placed, unplaced or moved since stays
  where it is, and a device changed since keeps its status until the next
  cycle sets it again.
- A write of the cycle the deployment refuses for its write rate (a
  self-hosted backend takes 4 MiB a second, and a first cycle writes its
  pages back to back) is tried again after a pause, up to six times
  (`paced`): a refused mutation changed nothing.
- Placing next to a socket reads only within the search's reach of it, as
  a map operation does (ADR 0047).
- The minute cron schedules one `collection.expireSite` per site with a
  stale read, instead of expiring them all itself; `releaseLibreNMS` and
  both unknown MAC lists read the site's MACs as one range.

## Consequences

- On a site of 3,000 pcs and 500 unknown MACs, the first cycle places
  1,500 pcs and brings 3,000 online in about 20 s: `recordSightings` takes
  1.4 s and 12,300 documents, then 79 pages of under 0.5 s each. A cycle
  that changes nothing takes 1.5 s and reads 16,200 documents in one
  transaction. The unknown MACs list answers in 0.9 s.
- The documents a cycle reads still grow with the site, about five per pc,
  so the limit of 32,000 now comes at about 6,000 pcs on a site rather
  than 2,000 MACs.
- What the network saw lands in two steps: a page settles seconds after
  the sightings are recorded on a first cycle, at once on a usual one.
  Should the action stop in between, the rest waits for the next cycle,
  five minutes by default.
