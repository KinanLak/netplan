import { HugeiconsIcon } from "@hugeicons/react";
import { ArrowDown01Icon } from "@hugeicons/core-free-icons";
import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from "@/components/ui/dropdown-menu";
import { useUnsavedPage, useUnsavedPart } from "@/admin/unsaved";

/** The parts of a site's page, in order, each an anchor of the page. */
export const SITE_PARTS = [
  { id: "general", label: "Général" },
  { id: "integrations", label: "Intégrations" },
  { id: "correspondances", label: "Correspondances" },
  { id: "buildings", label: "Bâtiments" },
  { id: "collections", label: "Dernières collectes" },
  { id: "danger", label: "Archivage et suppression" },
] as const;

export type SitePart = (typeof SITE_PARTS)[number]["id"];

// Buttons rather than `#` links: a hash change is a navigation, which the
// unsaved-changes guard would stop.
const goTo = (part: SitePart) =>
  document
    .getElementById(part)
    ?.scrollIntoView({ behavior: "smooth", block: "start" });

/** A bar that stays above the page and marks parts with unsaved changes. */
export function SiteNav({
  parts,
}: {
  parts: ReadonlyArray<(typeof SITE_PARTS)[number]>;
}) {
  const unsaved = useUnsavedPage();
  return (
    <nav
      aria-label="Sections du site"
      className="sticky top-0 z-10 border-b bg-background py-2"
    >
      <div className="@min-[52rem]/site:hidden">
        <DropdownMenu>
          <DropdownMenuTrigger
            className={cn(
              buttonVariants({ variant: "outline" }),
              "w-full justify-between",
            )}
          >
            <span className="flex items-center gap-1.5">
              Sections du site
              <UnsavedDot unsaved={unsaved} />
            </span>
            <HugeiconsIcon icon={ArrowDown01Icon} strokeWidth={1.5} />
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            {parts.map((part) => (
              <DropdownMenuItem key={part.id} onClick={() => goTo(part.id)}>
                <SectionLabel {...part} />
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <div className="hidden gap-1 @min-[52rem]/site:flex">
        {parts.map((part) => (
          <button
            type="button"
            key={part.id}
            onClick={() => goTo(part.id)}
            className="flex items-center gap-1.5 rounded-md px-2 py-1 text-sm text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            <SectionLabel {...part} />
          </button>
        ))}
      </div>
    </nav>
  );
}

function SectionLabel({ id, label }: { id: SitePart; label: string }) {
  const unsaved = useUnsavedPart(id);
  return (
    <>
      {label}
      <UnsavedDot unsaved={unsaved} />
    </>
  );
}

function UnsavedDot({ unsaved }: { unsaved: boolean }) {
  if (!unsaved) return null;
  return (
    <>
      <span aria-hidden className="size-1.5 rounded-full bg-primary" />
      <span className="sr-only">(modifications non enregistrées)</span>
    </>
  );
}
