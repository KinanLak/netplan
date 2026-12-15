---
status: accepted
date: 2026-12-15
title: Ports and cable ends carry their device's floor, so a floor reads its cabling in three index reads
---

# Ports and cable ends carry their device's floor, so a floor reads its cabling in three index reads

A floor's ports and cables were found through its devices: the floor's
devices first, then one read of ports per device and two of cables (one per
end). On a floor of 972 devices that is close to three thousand index reads,
and the self-hosted backend pays a fixed cost for each. The floor's path ends
did the same for its cables.

Reading the whole site's ports and cables at once and keeping the floor's
was faster on that floor, but it grows with the site, not the floor, and a
large site would reach Convex's limit on the documents one query reads.

## Decision

- A port repeats its device's floor (`ports.floorId`), and a cable each
  end's (`cables.aFloorId`, `bFloorId`), `null` while that device is on no
  floor. Indexes `ports.by_floor`, `cables.by_a_floor` and `by_b_floor`
  answer `getFloorPorts`, `getFloorCables` and the cables of
  `getFloorPathEnds`.
- The fields are required, so every insert names the floor and the
  typechecker finds a writer that forgets. Rows are given the floor where
  they are written: the map operations' executor, the inventory's new
  devices, `cables.connect`, LibreNMS's port adoption and the NetBox import.
- Whatever changes a device's floor (`device.place`, `device.unplace`, their
  undo) moves its ports and cable ends with it (`moveCablingToFloor`). A move
  within the floor touches no port or cable.

Measured on a floor of 972 devices, five first loads, median execution time:

|                    | Before | After  |
| ------------------ | ------ | ------ |
| `getFloorCables`   | 690 ms | 190 ms |
| `getFloorPorts`    | 575 ms | 375 ms |
| `getFloorPathEnds` | 900 ms | 515 ms |

What remains is the cost of the documents themselves: the floor's devices
alone take about 320 ms to read.

## Consequences

- A port or cable row whose floor disagrees with its device's is invisible
  on the map, or shown on the wrong floor. A new writer of ports, cables or a
  device's floor keeps them together; the map document's tests move a cabled
  device off its floor and onto another.
- The schema change ships without a migration: a backend with ports or
  cables refuses it until each row has its floor (`bun run dev:agent
  --reseed` for a local one).
