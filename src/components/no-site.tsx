import { Link } from "@tanstack/react-router";
import { buttonVariants } from "@/components/ui/button";
import { useCurrentUser } from "@/hooks/use-current-user";
import { isAdmin } from "@/lib/roles";
import { useCurrentSite } from "@/sites/useCurrentSite";

/**
 * A page of a site when there is none to show: the way in for an Admin, and
 * a reason for everyone else. Sites may exist, all archived (ADR 0033).
 */
export function NoSite() {
  const me = useCurrentUser();
  const { sites } = useCurrentSite();
  if (!me) return null;
  const allArchived = (sites?.length ?? 0) > 0;
  if (!isAdmin(me.role))
    return (
      <h1 className="text-lg font-semibold">
        {allArchived ? "Tous les sites sont archivés" : "Aucun site"}
      </h1>
    );
  return (
    <div className="flex justify-center rounded-lg border border-dashed p-8">
      <Link
        to="/admin/sites"
        search={allArchived ? {} : { create: true }}
        className={buttonVariants()}
      >
        {allArchived ? "Désarchiver un site" : "Créer un site"}
      </Link>
    </div>
  );
}
