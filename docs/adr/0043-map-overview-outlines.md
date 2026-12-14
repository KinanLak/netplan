---
status: accepted
date: 2026-12-14
title: The map renders only the devices in view, and below a zoom of 0.4 draws each as its outline, except where a cable path ends
---

# The map renders only the devices in view, and below a zoom of 0.4 draws each as its outline, except where a cable path ends

A floor of about a thousand devices fitted to the screen opens at a zoom near
0.17. Every device of the floor was rendered whole, in view or not: name,
icons, status dot, a switch's 48 port squares and their cable handles, about
16 elements each and 16,000 for the floor. At that zoom a name is two pixels
high.

## Decision

- Below a zoom of 0.4 (`OVERVIEW_ZOOM`), a device is its outline: one element
  the size of the device, with its surface, the border of its status (ADR 0029) and the glow of its selection. A PC, a socket and an endpoint keep
  the icon of their type, painted as a CSS mask on that element; a seen
  socket's icon keeps its colour (B13).
- A device stays whole at any zoom while a shown cable path (ADR 0029) or a
  cable being drawn (ADR 0025) joins it, since only a whole node has the
  handles a cable meets. A node drawn whole since its handles were last
  measured asks React Flow to measure them when a cable joins it, not
  before: asking for every node as a zoom crosses 0.4 froze the map.
- React Flow renders only the devices in view (`onlyRenderVisibleElements`).
- The full name stays in the hover tooltip (A17); the drawer, search and
  selection work on outlines as on whole nodes.

Measured on such a floor (production build, 972 devices, median of seven
loads), before and after:

|                                            | Before | After  |
| ------------------------------------------ | ------ | ------ |
| First device shown                         | 816 ms | 325 ms |
| Rendering while it opens                   | 394 ms | 81 ms  |
| Elements in the page                       | 15,899 | 2,220  |
| Long tasks zooming in, processor slowed 4× | 9.2 s  | 0.14 s |
| Long tasks panning, processor slowed 4×    | 6.7 s  | 0.25 s |

The type's icon drawn as an SVG element instead of a mask cost 1.7 times the
rendering, and three times the stalls on a slow processor.

## Consequences

- A port can be pressed only on a whole node: drawing or unplugging a cable
  starts above a zoom of 0.4, where a port is large enough to aim at.
- A device out of view is not in the page: code that looks a node up in the
  DOM runs once it is in view, as the flash after locating a device does.
- A floor small enough to fit above that zoom looks as before.
- A new device type gives its outline a look in `LOOKS`
  (`src/canvas/nodeTypes/overview.tsx`); the record's type requires it.
