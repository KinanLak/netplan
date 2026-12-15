---
status: accepted
date: 2026-12-15
title: Every page shares one sidebar, which holds the pages; tabs only switch sections within a page
---

# Every page shares one sidebar, which holds the pages; tabs only switch sections within a page

The map had a sidebar, the inventory and history had a top bar, and the admin
pages had their own tabs behind a gear or the account menu. Moving between
them changed where the navigation stood and what it offered, and some pages
(health, users, a site's settings) could only be found by someone who
already knew the way.

Every signed-in page now renders the same sidebar (`AppSidebar` in
`src/components/app-nav.tsx`): the logo, the site (a switcher outside the
administration, with a gear to the site's settings for an Admin), the pages Plan, Inventaire and Historique, and
for an Admin an Administration group listing `ADMIN_SECTIONS`. A page is a
link in that list; tabs and section bars stay inside a page for its parts
(accounts and settings of the users page, the parts of a site's page). The
map plugs its floors, search and undo into the same sidebar instead of having
its own. The site travels as `?site=` on every link, so changing page keeps
it.

What each page loads stays its own: the map's queries and presence heartbeat
live in the map's part of the sidebar, and the freshness block sits in the
sidebar only on the map; the inventory keeps it in its header, where folding
the sidebar cannot hide it (ADR 0026). Roles decide which links exist; a
Lecteur gets no Historique and no Administration, not a disabled one.

## Consequences

- A new page is a link in the sidebar's list (or in `ADMIN_SECTIONS`), never
  a new kind of bar.
- On a phone the sidebar is a sheet; choosing a page, a floor, a site or a
  search result closes it.
- Folding the sidebar is kept across pages, so anything a page must always
  show cannot live only in the sidebar.
