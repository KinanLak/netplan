---
status: accepted
date: 2026-12-14
title: A map operation reads only around the places it touches, and a wall is at most one cell long
---

# A map operation reads only around the places it touches, and a wall is at most one cell long

To check collisions, `mapOperations.apply` read every device, wall and
label of each floor an operation touched. Walls are one block per cell, so
a large floor holds thousands: on a floor of 3,169 wall blocks and 582
devices, moving one PC read 4,344 documents and took about 470 ms on the
server. Reading the whole floor also put every one of its rows in the
operation's read set, so any write on that floor, a device's status from
the collection cycle included, made it run again.

- The operation names its devices, walls and labels; planning reads those
  by id, and their floors as before.
- Its places are the rectangles it lays something on or slides something
  through: a created or placed device, a patched device where it ends, a
  moved device where it starts and ends (its way runs between the two), an
  added wall's block. Planning reads the walls and device positions that
  may touch their bounds, per floor, and nothing else of the floor. Labels
  and the rest of the floor are not read.
- Walls and positions carry the `row` of their top edge (one grid cell for
  walls, 100 units for positions), indexed with their column, so a region
  reads one index range per row between the columns it spans.
- A wall reaches at most one cell past its start, so the server refuses a
  wall longer than one cell; the editor only draws blocks.
- A device may be of any size, so each floor's `documentRevisions` row
  keeps the largest width and height it has held (`deviceExtent`), which
  only grows. A region looks that far before it. A floor whose extent is
  unknown is read whole once by the next operation that places something
  there, which records it.
- Devices the operation does not name are only in the way: planning keeps
  where they stand and never loads their identity. So planning no longer
  reads a floor through `placedDevicesOn` (ADR 0046); `getFloorDevices` and
  the cycle's placement next to a socket still do.

## Consequences

- Moving a PC on that floor reads 22 documents and takes about 50 ms on the
  server; the round trip a person waits for went from about 500 ms to
  80 ms.
- A write elsewhere on the floor, such as a device's status, no longer
  conflicts with an operation. Two operations on one floor still do,
  through its `documentRevisions` row.
- One very large device on a floor widens every region there for good.
- The schema change ships without a migration, as Netplan has no
  deployment to carry over: existing walls and positions would need their
  `row`, and a wall longer than one cell, which the editor never drew,
  would escape the collision checks.
