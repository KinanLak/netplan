---
status: accepted
date: 2026-12-14
title: Where a placed device stands lives in a row of its own, so a move rewrites no device
---

# Where a placed device stands lives in a row of its own, so a move rewrites no device

A device's placement (floor, position, size) lived on its `devices` row. A
Convex query wakes up whenever a row in a range it read changes, whatever
field changed, so every drag on the map rewrote a device and woke every
query that reads the floor's devices or the site's: the floor's ports,
cables, path ends and seen sockets, the site's inventory list and its count
of devices off the plan, the health page. Each wakes once per signed-in
user, since Convex caches a query per identity. On a floor of 582 devices,
one move cost about 3 seconds of query execution before anyone else did
anything.

- `devices.placement` keeps only the floor (`{ floorId }`), which changes
  when a device reaches, leaves or changes floor.
- `devicePositions` holds, for each device with a placement, its floor,
  position and size, and who moved it last. A move or a resize within the
  floor rewrites that row only.
- Only the map operations write both, and keep them together: a device has
  a position row exactly when it has a placement. `placedDevicesOn` reads a
  floor's devices with their positions; `getFloorDevices`, the operations'
  planning and the cycle's placement next to a socket go through it.
- The map's document and operations keep their shape: a placed device is
  still flat (`floorId`, `position`, `size`) for the client.

## Consequences

- A move wakes `getFloorDevices` and the floor's revision, and nothing that
  reads ports, cables, sightings or the inventory.
- `devices.updatedAt` and `updatedBy` no longer change with a move; the
  position row carries them.
- The schema change ships without a migration
  ([owner instance](../operations/owner-instance.md)): a backend with placed
  devices refuses it until each placement's position and size move to a
  `devicePositions` row.
