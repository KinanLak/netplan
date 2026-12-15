---
status: accepted
date: 2026-12-15
title: A NetBox import merges devices, ports and cables in steps, each a transaction that reads the site at once
---

# A NetBox import merges devices, ports and cables in steps, each a transaction that reads the site at once

One mutation, `netboxImport.apply`, merged an import: for every device it
wrote, it read the device's MACs twice, its ports and its floor, four reads
each. A transaction takes at most 4,096 reads, so an import of about a
thousand devices failed, every fifteen minutes; measured, 2,021 devices
fail on the first read of their ports. A first import of a large site also
writes more than a transaction takes: 6,063 devices with their MACs, ports
and cables are about 18,000 writes, for a limit of 16,000.

The import is now four steps, each a mutation of its own that checks the
cycle still holds the site and the settings are those NetBox was read with:

1. `apply` merges the devices and their MACs, reading the site's MACs as
   one range, and replaces the import reviews. It returns which device each
   NetBox device now is.
2. `applyPorts` gives NetBox's ports to a batch of those devices (at most
   500 devices and 2,000 ports).
3. `applyCables` lays a batch of NetBox's cables (at most 1,000), reading
   the site's ports and cables as one range each; a cable's floors come
   from its ports (ADR 0048).
4. `finishImport` removes the NetBox cables the import neither laid nor
   kept, unless they touch an absent device, and dates the import.

The cycle's action runs them in order; a step refused for the deployment's
write rate is tried again after a pause (`paced`, ADR 0049).

## Consequences

- On a generated site of 6,063 devices, 9,024 ports and 3,000 cables, a
  first import takes 12.5 s over 19 steps, the longest 2 s; an import that
  changes nothing takes 10.8 s.
- An action that stops between steps leaves the import half done. Each step
  decides from what the base holds, so the next import, fifteen minutes
  later, finishes it; until then a device may lack its ports or cables.
- The first step still writes every device and MAC in one transaction, so
  a first import of more than about 10,000 devices is refused.
- Releasing NetBox, or moving to another instance, still rebinds every
  device in one transaction, so it is refused past about 2,000 devices.
