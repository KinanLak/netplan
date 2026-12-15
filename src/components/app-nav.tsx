import { HugeiconsIcon } from "@hugeicons/react";
import {
  MapIcon,
  Settings01Icon,
  PackageIcon,
  WorkHistoryIcon,
} from "@hugeicons/core-free-icons";
import { Link, useLinkProps, useParams } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { ADMIN_SECTIONS } from "@/admin/sections";
import { buttonVariants } from "@/components/ui/button";
import { ModeToggle } from "@/components/mode-toggle";
import { NetplanLogo } from "@/components/netplan-logo";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarProvider,
  SidebarTrigger,
  useSidebar,
} from "@/components/ui/sidebar";
import { useCanEdit, useCurrentUser } from "@/hooks/use-current-user";
import { isAdmin } from "@/lib/roles";
import { cn } from "@/lib/utils";
import { SidebarAccount } from "@/panels/SidebarAccount";
import { CollectionFreshness } from "@/sites/CollectionFreshness";
import { SiteSwitcher } from "@/sites/SiteSwitcher";
import { useCurrentSite } from "@/sites/useCurrentSite";

const pages = [
  { to: "/", label: "Plan", icon: MapIcon },
  { to: "/inventory", label: "Inventaire", icon: PackageIcon },
  { to: "/history", label: "Historique", icon: WorkHistoryIcon },
] as const;

const linkClass =
  "flex h-9 items-center gap-3 rounded-md px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring";
const inactiveProps = {
  className:
    "text-muted-foreground hover:bg-sidebar-accent hover:text-foreground",
};
const activeProps = {
  className:
    "bg-primary font-medium text-primary-foreground hover:bg-primary hover:text-primary-foreground",
};

/** The map adds floor navigation and undo here. Other pages need neither
 * the map's queries nor its presence heartbeat. */
export function AppSidebar({
  children,
  tools,
  admin = false,
}: {
  children?: ReactNode;
  tools?: ReactNode;
  admin?: boolean;
}) {
  const { site, sites } = useCurrentSite();
  const { siteId } = useParams({ strict: false });
  const selected = sites?.find((item) => item.id === siteId) ?? site;
  const search = selected ? { site: selected.id } : {};
  const me = useCurrentUser();
  const canEdit = useCanEdit();
  const { setOpenMobile, isMobile } = useSidebar();
  const close = () => setOpenMobile(false);
  // The logo leads to the map without being a second "current page" there.
  const logo = useLinkProps({ to: "/", search, onClick: close });

  return (
    <Sidebar className="border-r">
      <SidebarHeader className="h-16 flex-row items-center justify-between pr-3 pl-1">
        <a {...logo} aria-current={undefined} aria-label="Retour au plan">
          <NetplanLogo size={28} />
        </a>
        <div className="flex items-center gap-1">
          <ModeToggle />
          {!children || isMobile ? (
            <SidebarTrigger
              aria-label="Masquer le panneau latéral"
              title="Masquer le panneau latéral"
            />
          ) : null}
        </div>
      </SidebarHeader>
      <SidebarContent className="gap-4 px-3 pb-3 [&>*]:shrink-0">
        {selected ? (
          <div className="flex min-h-14 shrink-0 items-center gap-1 border-y py-2">
            <div className="min-w-0 flex-1">
              {admin ? (
                <div
                  className="truncate px-2 text-sm font-medium"
                  title={selected.name}
                >
                  {selected.name}
                  {selected.archived ? " (archivé)" : ""}
                </div>
              ) : (
                <SiteSwitcher />
              )}
            </div>
            {isAdmin(me?.role) && !siteId ? (
              <Link
                to="/admin/sites/$siteId"
                params={{ siteId: selected.id }}
                onClick={close}
                title="Paramètres du site"
                aria-label={`Paramètres du site « ${selected.name} »`}
                className={buttonVariants({
                  variant: "ghost",
                  size: "icon-sm",
                  className: "text-muted-foreground",
                })}
              >
                <HugeiconsIcon icon={Settings01Icon} strokeWidth={1.5} />
              </Link>
            ) : null}
          </div>
        ) : null}
        <nav aria-label="Pages" className="grid gap-1">
          {pages.map(({ to, icon, label }) =>
            to === "/history" && !canEdit ? null : (
              <Link
                key={to}
                to={to}
                search={search}
                onClick={close}
                className={linkClass}
                activeOptions={{ exact: true, includeSearch: false }}
                inactiveProps={inactiveProps}
                activeProps={activeProps}
              >
                <HugeiconsIcon icon={icon} size={18} strokeWidth={1.6} />
                {label}
              </Link>
            ),
          )}
        </nav>
        {children}
        <div className="mt-auto space-y-4">
          {/* The map's own place for it; the inventory shows it in its
              header, where folding the sidebar cannot hide it (ADR 0026). */}
          {children && selected ? (
            <CollectionFreshness
              siteId={selected.id}
              withShortcut
              className="px-2 text-xs text-muted-foreground [&>span]:mt-1"
            />
          ) : null}
          {isAdmin(me?.role) ? (
            <nav
              aria-label="Administration"
              className="grid gap-1 border-t pt-4"
            >
              <h2 className="mb-1 px-3 text-xs font-medium text-muted-foreground">
                Administration
              </h2>
              {ADMIN_SECTIONS.map(({ to, label, icon }) => (
                <Link
                  key={to}
                  to={to}
                  search={search}
                  onClick={close}
                  className={linkClass}
                  activeOptions={{ includeSearch: false }}
                  inactiveProps={inactiveProps}
                  activeProps={activeProps}
                >
                  <HugeiconsIcon icon={icon} size={18} strokeWidth={1.6} />
                  {label}
                </Link>
              ))}
            </nav>
          ) : null}
        </div>
      </SidebarContent>
      {tools}
      <SidebarFooter className="border-t px-5 py-3">
        <SidebarAccount />
      </SidebarFooter>
    </Sidebar>
  );
}

export function PageLayout({
  children,
  admin = false,
  wide = false,
  scrollRestorationId,
}: {
  children: ReactNode;
  admin?: boolean;
  /** A table that needs the room, such as the inventory's. */
  wide?: boolean;
  scrollRestorationId?: string;
}) {
  return (
    <SidebarProvider className="h-svh overflow-hidden">
      <AppSidebar admin={admin} />
      <div className="flex min-w-0 flex-1 flex-col">
        <CollapsedNavigation admin={admin} />
        <main
          data-scroll-restoration-id={scrollRestorationId}
          className="min-w-0 flex-1 overflow-y-auto"
        >
          <div
            className={cn(
              "mx-auto w-full p-4 md:p-8 lg:px-10",
              wide ? "max-w-[100rem]" : "max-w-7xl",
            )}
          >
            {children}
          </div>
        </main>
      </div>
    </SidebarProvider>
  );
}

function CollapsedNavigation({ admin }: { admin: boolean }) {
  const { open, isMobile } = useSidebar();
  const { site } = useCurrentSite();
  if (open && !isMobile) return null;
  return (
    <div className="flex h-12 shrink-0 items-center gap-3 border-b bg-sidebar px-3">
      <SidebarTrigger
        aria-label="Afficher le panneau latéral"
        title="Afficher le panneau latéral"
      />
      <span className="truncate text-sm font-medium">
        {admin ? "Administration" : (site?.name ?? "NetPlan")}
      </span>
    </div>
  );
}

export function PageHeader({
  title,
  children,
}: {
  title: ReactNode;
  children?: ReactNode;
}) {
  return (
    <header className="flex flex-wrap items-center justify-between gap-3">
      <h1 className="min-w-0 text-xl font-semibold tracking-tight wrap-anywhere sm:text-2xl">
        {title}
      </h1>
      {children}
    </header>
  );
}
