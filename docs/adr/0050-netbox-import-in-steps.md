---
status: accepted
date: 2026-12-15
title: A NetBox import merges devices, ports and cables in steps of a bounded size
---

# A NetBox import merges devices, ports and cables in steps of a bounded size

One mutation, `netboxImport.apply`, merged an import: for every device it
wrote, it read the device's MACs twice, its ports and its floor, four reads
each. A transaction takes at most 4,096 reads, so an import of about a
thousand devices failed, every fifteen minutes; measured, 2,021 devices
fail on the first read of their ports. A first import of a large site also
writes more than a transaction takes: 6,063 devices with their MACs, ports
and cables are about 18,000 writes, for a limit of 16,000.

The import is now a sequence of steps, each a mutation of its own that
checks the cycle still holds the site and the settings are those NetBox was
read with, and that writes at most 3,000 reads' and 10,000 writes' worth (a
write to an existing document reads it):

1. `apply` merges the devices and their MACs. A MAC a device loses is
   looked up and freed, and the device's list says so at once, so a call
   out of budget leaves less for the next; nothing is read for a device
   whose MACs stay. Out of budget, it says so and the action calls it again; each
   call plans from what the base holds by then, so the devices written
   already need nothing more. The last call replaces the import reviews.
   Each call returns which device each NetBox device it went through now is.
2. `applyPorts` gives NetBox's ports to those devices, as many as its budget
   takes, skipping one deleted since, and returns where each NetBox port now
   is, on its device's floor.
3. `applyCables` lays NetBox's cables, 300 at a time, between the ports the
   previous step returned, read again for their floor, never ports found by their NetBox id alone: an
   absent device keeps its ports, so that id may name an older one. A
   cable's floors are its ports' (ADR 0048).
4. The action reads the site's NetBox cables a page at a time and
   `dropCables` removes, 500 at a time, those the import neither laid nor
   kept, unless they touch an absent device. `finishImport` dates the
   import.

The cycle's action runs them in order; a step refused for the deployment's
write rate is tried again after a pause (`paced`, ADR 0049).

## Consequences

- On a generated site of 6,063 devices, 9,024 ports and 3,000 cables, a
  first import takes 10.1 s (one device step, 13 port steps, 10 cable
  steps, the longest 0.9 s); an import that changes nothing takes 4.7 s.
- An action that stops between steps leaves the import half done. Each step
  decides from what the base holds, so the next import, fifteen minutes
  later, finishes it; until then a device may lack its ports or cables.
- NetBox's devices still reach `apply` as one array, and a Convex array
  holds 8,192 values: a site with more devices is refused, as it was
  before.
- Releasing NetBox, or moving to another instance, still rebinds every
  device in one transaction, so it is refused past about 2,000 devices.
