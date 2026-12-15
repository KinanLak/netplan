import { HugeiconsIcon } from "@hugeicons/react";
import {
  Add01Icon,
  ArrowDown01Icon,
  Search01Icon,
} from "@hugeicons/core-free-icons";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useQuery } from "convex/react";
import { useEffect, useState } from "react";
import { ListPageSkeleton, ListSkeleton } from "@/components/loading-skeletons";
import { Pending } from "@/components/pending";
import { PageLayout, PageHeader } from "@/components/app-nav";
import { CollectionFreshness } from "@/sites/CollectionFreshness";
import { NoSite } from "@/components/no-site";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Kbd } from "@/components/ui/kbd";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { coverageByType } from "@/devices/coverage";
import type { TypeCoverage } from "@/devices/coverage";
import { getDeviceKindLabel } from "@/devices/deviceKindRegistry";
import { DEVICE_STATUS_LABELS } from "@/devices/status";
import { cn } from "@/lib/utils";
import {
  readHiddenColumns,
  sortRows,
  writeHiddenColumns,
} from "@/inventory/columns";
import {
  applyFilters,
  facetCounts,
  NO_FILTERS,
  filtersOf,
  isFiltered,
  parseInventorySearch,
  sortOf,
  toSearch,
} from "@/inventory/filters";
import type { Sort } from "@/inventory/columns";
import type {
  InventoryFilters,
  InventorySearch,
  Placement,
} from "@/inventory/filters";
import { ColumnPicker, InventoryTable } from "@/inventory/InventoryTable";
import { useRestoredScroll } from "@/inventory/useRestoredScroll";
import { useTableRoom } from "@/inventory/useTableRoom";
import { ImportReviews } from "@/sites/ImportReviews";
import { UnknownMacs } from "@/sites/UnknownMacs";
import { CreateDeviceDialog } from "@/devices/CreateDeviceDialog";
import { Segmented } from "@/components/segmented";
import { UnderlineTabs } from "@/components/underline-tabs";
import {
  siteSearch,
  useCanEditSite,
  useCurrentSite,
} from "@/sites/useCurrentSite";
import type { SiteSummary } from "@/sites/useCurrentSite";
import type { DeviceStatus, DeviceType } from "@/types/map";
import { api } from "../../../convex/_generated/api";

type StatusFilter = "all" | DeviceStatus;
type TypeFilter = "all" | DeviceType;

/**
 * Filters and order live in the URL (A62), and so do the unknown MACs'
 * search and their ignored list's state; the map's links open it filtered.
 */
const inventorySearch = (
  search: Record<string, unknown>,
): InventorySearch & {
  site?: string;
  view?: "unknown";
  mq?: string;
  ignored?: true;
} => ({
  ...siteSearch(search),
  ...parseInventorySearch(search),
  view: search.view === "unknown" ? ("unknown" as const) : undefined,
  mq: typeof search.mq === "string" && search.mq !== "" ? search.mq : undefined,
  ignored: search.ignored === true || search.ignored === "1" ? true : undefined,
});

export const Route = createFileRoute("/_authed/inventory")({
  ssr: false,
  // Rendered by the server, so a slow link shows the frame at once.
  pendingComponent: ListPageSkeleton,
  validateSearch: inventorySearch,
  head: () => ({ meta: [{ title: "Inventaire" }] }),
  component: InventoryPage,
});

function InventoryPage() {
  const { site } = useCurrentSite();
  return (
    <PageLayout wide scrollRestorationId="inventory-page">
      {site === undefined ? (
        <Pending>
          <ListSkeleton />
        </Pending>
      ) : site === null ? (
        <NoSite />
      ) : (
        <SiteInventory key={site.id} site={site} />
      )}
    </PageLayout>
  );
}

const PLACEMENT_FILTERS: Array<{ value: Placement; label: string }> = [
  { value: "all", label: "Tous" },
  { value: "placed", label: "Sur le plan" },
  { value: "unplaced", label: "Hors plan" },
];

const STATUS_FILTERS: Array<{ value: StatusFilter; label: string }> = [
  { value: "all", label: "Tous les états" },
  { value: "up", label: DEVICE_STATUS_LABELS.up },
  { value: "down", label: DEVICE_STATUS_LABELS.down },
  { value: "stale", label: DEVICE_STATUS_LABELS.stale },
  { value: "unknown", label: DEVICE_STATUS_LABELS.unknown },
];

function SiteInventory({ site }: { site: SiteSummary }) {
  const devices = useQuery(api.devices.listForSite, { siteId: site.id });
  const canEdit = useCanEditSite();
  const search = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  // Typing runs ahead of the URL: each navigation first waits for the root's
  // session check, and a field fed only by the URL would drop keystrokes.
  const [draft, setDraft] = useState<string | null>(null);
  const fromUrl = filtersOf(search);
  const filters = { ...fromUrl, query: draft ?? fromUrl.query };
  const sort = sortOf(search);
  const [creating, setCreating] = useState(false);
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const [sheetId, setSheetId] = useState<string | null>(null);
  const [macDraft, setMacDraft] = useState<string | null>(null);
  const { measureFilters, room: tableHeight } = useTableRoom();
  const [hidden, setHidden] = useState(readHiddenColumns);
  useSlashToSearch();
  useRestoredScroll("inventory-page", devices !== undefined);
  useRestoredScroll("inventory-table", devices !== undefined);

  const navigateTo = (next: Partial<InventoryFilters>, nextSort: Sort) =>
    navigate({
      search: (current) => ({
        ...siteSearch(current),
        mq: current.mq,
        ignored: current.ignored,
        ...toSearch({ ...filters, ...next }, nextSort),
      }),
      replace: true,
      // A filter changes the rows, not where the reader is; the router would
      // otherwise put back the table's old scroll over a row just scrolled to
      // (A60).
      resetScroll: false,
    });
  const update = (next: Partial<InventoryFilters>, nextSort = sort) => {
    if (next.query !== undefined) setDraft(null);
    void navigateTo(next, nextSort);
  };
  const typeQuery = (query: string) => {
    setDraft(query);
    void navigateTo({ query }, sort).then(() =>
      setDraft((current) => (current === query ? null : current)),
    );
  };

  const setMacSearch = (next: { mq?: string; ignored?: true }) =>
    navigate({
      search: (current) => ({ ...current, ...next }),
      replace: true,
      resetScroll: false,
    });
  const typeMacQuery = (query: string) => {
    setMacDraft(query);
    void setMacSearch({ mq: query || undefined }).then(() =>
      setMacDraft((current) => (current === query ? null : current)),
    );
  };

  const all = devices ?? [];
  // Only Éditeurs see unknown MACs, and only a site that has some gets a tab.
  const unknownMacs = useQuery(
    api.unknownMacs.listForSite,
    canEdit ? { siteId: site.id } : "skip",
  );
  const ignoredMacs = useQuery(
    api.unknownMacs.listIgnored,
    canEdit ? { siteId: site.id } : "skip",
  );
  const macTabs = (unknownMacs?.length ?? 0) + (ignoredMacs?.length ?? 0) > 0;
  const view = search.view ?? "devices";
  const coverage = coverageByType(all);
  // A type whose last device went away, here or in another tab, filters nothing.
  const type = coverage.some((entry) => entry.type === filters.type)
    ? filters.type
    : "all";
  const active = { ...filters, type };
  const counts = facetCounts(all, active);
  const typeFilters = [
    { value: "all" as const, label: "Tous les types" },
    ...coverage.map((entry) => ({
      value: entry.type,
      label: getDeviceKindLabel(entry.type),
    })),
  ];
  const statuses = STATUS_FILTERS.map(({ value, label }) => ({
    value,
    label,
    count: counts.status[value],
  }));
  const shown = sortRows(applyFilters(all, active), sort);
  const filtered = isFiltered(active);
  const reset = () => update(NO_FILTERS);
  // After the create dialog closes: the filters are cleared from the URL as
  // it is then, keeping the reader's order, and the devices' tab comes back.
  const showEveryDevice = () => {
    setDraft(null);
    void navigate({
      search: (current) => ({
        ...siteSearch(current),
        mq: current.mq,
        ignored: current.ignored,
        ...toSearch(NO_FILTERS, sortOf(current)),
      }),
      replace: true,
      resetScroll: false,
    });
  };

  // A coverage count shows what is left to draw, so no other filter may hide it.
  const showUnplaced = (next: TypeFilter) => {
    const again = type === next && filters.placement === "unplaced";
    update({
      query: "",
      status: "all",
      absent: false,
      type: again ? "all" : next,
      placement: again ? "all" : "unplaced",
    });
  };

  return (
    <div className="space-y-6">
      <PageHeader title="Inventaire">
        {canEdit ? (
          <Button onClick={() => setCreating(true)}>
            <HugeiconsIcon icon={Add01Icon} strokeWidth={2} />
            Créer un équipement
          </Button>
        ) : null}
      </PageHeader>

      <CollectionFreshness siteId={site.id} className="w-fit max-w-sm" />

      {canEdit ? <ImportReviews siteId={site.id} /> : null}

      {macTabs ? (
        <UnderlineTabs
          label="Vue"
          idPrefix="inventory"
          value={view}
          onChange={(next) =>
            void navigate({
              search: (current) => ({
                ...current,
                view: next === "unknown" ? ("unknown" as const) : undefined,
              }),
              replace: true,
            })
          }
          tabs={[
            { value: "devices", label: "Équipements", count: all.length },
            {
              value: "unknown",
              label: "MAC inconnues",
              count: unknownMacs?.length ?? 0,
            },
          ]}
        />
      ) : null}

      {macTabs && view === "unknown" ? (
        <div
          id="inventory-panel"
          role="tabpanel"
          aria-labelledby="inventory-tab-unknown"
        >
          <UnknownMacs
            siteId={site.id}
            query={macDraft ?? search.mq ?? ""}
            onQueryChange={typeMacQuery}
            showIgnored={search.ignored === true}
            onShowIgnoredChange={(open) =>
              void setMacSearch({ ignored: open ? true : undefined })
            }
          />
        </div>
      ) : (
        <div
          id="inventory-panel"
          role={macTabs ? "tabpanel" : undefined}
          aria-labelledby={macTabs ? "inventory-tab-devices" : undefined}
          className="@container space-y-2"
        >
          {coverage.length > 0 ? (
            <PlanCoverage
              coverage={coverage}
              active={filters.placement === "unplaced" ? type : null}
              onSelect={showUnplaced}
            />
          ) : null}

          {devices === undefined ? (
            <Pending>
              <ListSkeleton />
            </Pending>
          ) : all.length === 0 ? null : (
            <>
              {/* The filters stay in reach while the page scrolls (A63). */}
              <div
                ref={measureFilters}
                className="sticky top-0 z-20 -mx-1 space-y-2 bg-background px-1 py-2"
              >
                <div className="grid grid-cols-2 items-center gap-2 @min-[56rem]:grid-cols-[minmax(12rem,1fr)_12rem_11rem_auto]">
                  <div className="relative col-span-2 min-w-0 @min-[56rem]:col-span-1">
                    <HugeiconsIcon
                      icon={Search01Icon}
                      size={16}
                      strokeWidth={1.5}
                      className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-foreground"
                    />
                    <Input
                      type="search"
                      value={filters.query}
                      onChange={(event) => typeQuery(event.target.value)}
                      placeholder="Nom, hostname, MAC, IP, emplacement…"
                      aria-label="Rechercher un équipement"
                      aria-keyshortcuts="/"
                      className="pr-9 pl-8"
                    />
                    {filters.query ? null : (
                      <Kbd className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2">
                        /
                      </Kbd>
                    )}
                  </div>
                  <Select
                    items={typeFilters}
                    value={type}
                    onValueChange={(value) => {
                      if (value) update({ type: value });
                    }}
                  >
                    <SelectTrigger aria-label="Type" className="w-full min-w-0">
                      <SelectValue className="min-w-0 truncate" />
                    </SelectTrigger>
                    <SelectContent>
                      {typeFilters.map(({ value, label }) => (
                        <SelectItem key={value} value={value}>
                          {label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Select
                    items={statuses}
                    value={filters.status}
                    onValueChange={(status) => {
                      if (status) update({ status });
                    }}
                  >
                    <SelectTrigger aria-label="État" className="w-full min-w-0">
                      <SelectValue className="min-w-0 truncate" />
                    </SelectTrigger>
                    <SelectContent>
                      {statuses.map(({ value, label, count }) => (
                        <SelectItem key={value} value={value}>
                          {label}{" "}
                          <span className="ml-auto pl-2 text-muted-foreground tabular-nums">
                            {count}
                          </span>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <div className="col-span-2 @min-[56rem]:col-span-1">
                    <Segmented
                      label="Emplacement"
                      value={filters.placement}
                      onChange={(placement) => update({ placement })}
                      options={PLACEMENT_FILTERS.map(({ value, label }) => ({
                        value,
                        label,
                        count: counts.placement[value],
                      }))}
                    />
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <div
                    className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-sm text-muted-foreground"
                    aria-live="polite"
                  >
                    <span>
                      {filtered
                        ? `${shown.length} sur ${all.length} équipement${all.length > 1 ? "s" : ""}`
                        : `${all.length} équipement${all.length > 1 ? "s" : ""}`}
                    </span>
                    {/* Shown only when NetBox has dropped some (ADR 0039). */}
                    {counts.absent > 0 || active.absent ? (
                      <button
                        type="button"
                        aria-pressed={active.absent}
                        onClick={() => update({ absent: !active.absent })}
                        className={cn(
                          "rounded-sm underline-offset-2 outline-none hover:text-foreground hover:underline focus-visible:ring-[3px] focus-visible:ring-ring",
                          active.absent && "font-medium text-foreground",
                        )}
                      >
                        {counts.absent}{" "}
                        {counts.absent > 1
                          ? "absents de NetBox"
                          : "absent de NetBox"}
                      </button>
                    ) : null}
                    {/* An empty result offers the same button in its place. */}
                    {filtered && shown.length > 0 ? (
                      <button
                        type="button"
                        onClick={reset}
                        className="rounded-sm underline-offset-2 outline-none hover:text-foreground hover:underline focus-visible:ring-[3px] focus-visible:ring-ring"
                      >
                        Réinitialiser les filtres
                      </button>
                    ) : null}
                  </div>
                  <ColumnPicker
                    hidden={hidden}
                    onChange={(next) => {
                      setHidden(next);
                      writeHiddenColumns(next);
                    }}
                  />
                </div>
              </div>

              {shown.length === 0 ? (
                <div className="flex justify-center rounded-lg border border-dashed p-8">
                  <Button variant="outline" size="sm" onClick={reset}>
                    Réinitialiser les filtres
                  </Button>
                </div>
              ) : (
                <InventoryTable
                  rows={shown}
                  site={site}
                  canEdit={canEdit}
                  hidden={hidden}
                  sort={sort}
                  onSort={(next) => update({}, next)}
                  highlightId={highlightId}
                  sheetId={sheetId}
                  onSheetChange={setSheetId}
                  maxHeight={tableHeight}
                />
              )}
            </>
          )}
        </div>
      )}

      {canEdit ? (
        <CreateDeviceDialog
          site={site}
          open={creating}
          onOpenChange={setCreating}
          onCreated={(deviceId) => {
            // The new row may hide behind a filter, and in a long list it is
            // easy to miss: show it and light it (A60).
            showEveryDevice();
            setHighlightId(deviceId);
            window.setTimeout(
              () =>
                setHighlightId((current) =>
                  current === deviceId ? null : current,
                ),
              2_500,
            );
          }}
        />
      ) : null}
    </div>
  );
}

/** « / » puts the cursor in the search, from anywhere but a field. */
function useSlashToSearch() {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey) {
        return;
      }
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable ||
          target.closest("input, textarea, select, [role='dialog']"))
      ) {
        return;
      }
      // The tab shown has one search: the devices' or the MACs'.
      const search = document.querySelector<HTMLInputElement>(
        "main input[type='search']",
      );
      if (!search) return;
      event.preventDefault();
      search.focus();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}

/**
 * Per type, how many devices stand on the plan; each count opens the ones
 * still to draw (ADR 0026).
 */
function PlanCoverage({
  coverage,
  active,
  onSelect,
}: {
  coverage: Array<TypeCoverage>;
  active: TypeFilter | null;
  onSelect: (type: DeviceType) => void;
}) {
  const siteTotal = coverage.reduce((sum, entry) => sum + entry.total, 0);
  const sitePlaced = coverage.reduce((sum, entry) => sum + entry.placed, 0);
  return (
    <details
      className="group/coverage rounded-lg border bg-card"
      open={sitePlaced < siteTotal}
    >
      <summary className="flex cursor-pointer list-none items-center gap-3 rounded-lg px-3 py-2.5 text-sm focus-visible:ring-2 focus-visible:ring-ring">
        <HugeiconsIcon
          icon={ArrowDown01Icon}
          size={16}
          className="-rotate-90 transition-transform group-open/coverage:rotate-0"
        />
        <span className="font-medium">Couverture du plan</span>
        <span className="text-muted-foreground tabular-nums">
          {sitePlaced}/{siteTotal}
        </span>
        {sitePlaced < siteTotal ? (
          <span className="ml-auto text-xs font-medium">
            {siteTotal - sitePlaced} hors plan
          </span>
        ) : null}
      </summary>
      <div className="grid grid-cols-2 gap-2 border-t p-2 @2xl:grid-cols-3 @5xl:grid-cols-6">
        {coverage.map(({ type, placed, total }) => {
          const missing = total - placed;
          return (
            <button
              key={type}
              type="button"
              disabled={missing === 0}
              aria-pressed={active === type}
              onClick={() => onSelect(type)}
              className={cn(
                "flex flex-col gap-2 rounded-md p-2 text-left text-sm enabled:border outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring enabled:hover:bg-muted",
                active === type && "border-primary bg-muted",
              )}
            >
              <span className="flex grow items-baseline justify-between gap-2">
                <span className="font-medium">{getDeviceKindLabel(type)}</span>
                <span className="text-muted-foreground tabular-nums">
                  {placed}/{total}
                </span>
              </span>
              <span className="h-1.5 overflow-hidden rounded-full bg-muted">
                <span
                  className="block h-full bg-primary"
                  style={{ width: `${(placed / total) * 100}%` }}
                />
              </span>
              {missing === 0 ? null : (
                <span className="text-xs">{missing} hors plan</span>
              )}
            </button>
          );
        })}
      </div>
    </details>
  );
}
