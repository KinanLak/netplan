import { Outlet, createFileRoute } from "@tanstack/react-router";
import { ListPageSkeleton } from "@/components/loading-skeletons";
import { PageLayout } from "@/components/app-nav";
import { siteSearch } from "@/sites/useCurrentSite";
import { useCurrentUser } from "@/hooks/use-current-user";
import { isAdmin } from "@/lib/roles";

export const Route = createFileRoute("/_authed/admin")({
  ssr: false,
  validateSearch: siteSearch,
  // Rendered by the server, so a slow link shows the frame at once.
  pendingComponent: ListPageSkeleton,
  head: () => ({ meta: [{ title: "Administration" }] }),
  component: AdminShell,
});

// The server refuses every admin function to anyone else; this only spares
// them a page of errors.
function AdminShell() {
  const me = useCurrentUser();
  if (me === undefined) return <ListPageSkeleton />;
  return (
    <PageLayout admin>
      {isAdmin(me.role) ? (
        <Outlet />
      ) : (
        <h1 className="text-lg font-semibold">Réservé aux administrateurs</h1>
      )}
    </PageLayout>
  );
}
