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
  located for its history, a status and its presence event, it returns
  instead of writing.
- The cycle's action hands that work to `settleSightings`, a page at a time
  (`settlePages`: at most 20 placements, or 400 devices), each page a
  transaction of its own that checks the cycle still holds the site. The
  counts the step reports, placements included, are those of the pages.
- A follow-up write the deployment refuses for its write rate (a
  self-hosted backend takes 4 MiB a second, and a first cycle writes its
  pages back to back) is tried again after a pause, up to six times
  (`paced`); so is each page of the history snapshot.
- Placing next to a socket reads only within the search's reach of it, as
  a map operation does (ADR 0047).
- The minute cron schedules one `collection.expireSite` per site with a
  stale read, instead of expiring them all itself; `releaseLibreNMS` and
  `unknownMacs.listForSite` read the site's MACs as one range.

## Consequences

- On a site of 3,000 pcs and 500 unknown MACs, the first cycle places
  1,500 pcs and brings 3,000 online in about 20 s: `recordSightings` takes
  1.1 s and 9,200 documents, then 79 pages of under 0.5 s each. A cycle
  that changes nothing takes 1.5 s and reads 16,200 documents in one
  transaction. The unknown MACs list answers in 0.9 s.
- The documents a cycle reads still grow with the site, about five per pc,
  so the limit of 32,000 now comes at about 6,000 pcs on a site rather
  than 2,000 MACs.
- A cycle whose action stops between pages leaves the rest unsettled:
  statuses and history catch up at the next cycle; a device that moved to
  a new socket and was not placed stays where it was, as when no free spot
  was found.
