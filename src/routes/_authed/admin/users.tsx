import { PageHeader } from "@/components/app-nav";
import { HugeiconsIcon } from "@hugeicons/react";
import {
  Alert02Icon,
  Search01Icon,
  MailSend01Icon,
  MoreHorizontalIcon,
  UserAdd01Icon,
} from "@hugeicons/core-free-icons";
import { UnderlineTabs } from "@/components/underline-tabs";
import {
  Link,
  createFileRoute,
  useLocation,
  useNavigate,
} from "@tanstack/react-router";
import { useAction, useQuery } from "convex/react";
import { useOnlineMutation } from "@/hooks/use-online-mutation";
import type { FunctionReturnType } from "convex/server";
import { useState } from "react";
import type { FormEvent } from "react";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { NO_FILTER, describeUntil, matchesFilter } from "@/admin/users";
import type { UserFilter, UserStatus } from "@/admin/users";
import { CopyValue } from "@/components/copy-value";
import { IconNote } from "@/components/icon-note";
import { Time } from "@/components/time";
import { failureMessage } from "@/lib/errors";
import { ageHint } from "@/lib/time";
import { useCurrentUser } from "@/hooks/use-current-user";
import { useFlash } from "@/hooks/use-flash";
import { useNow } from "@/hooks/use-now";
import { activePresences } from "@/lib/presence";
import { ROLE_LABELS } from "@/lib/roles";
import { Pending } from "@/components/pending";
import { api } from "../../../../convex/_generated/api";
import { ROLES } from "../../../../convex/lib/roles";
import type { Role } from "../../../../convex/lib/roles";
import { invitationProblem } from "../../../../convex/lib/userAccounts";
import type { InvitationField } from "../../../../convex/lib/userAccounts";

export const Route = createFileRoute("/_authed/admin/users")({
  head: () => ({
    meta: [{ title: "Utilisateurs · Administration" }],
  }),
  component: UsersPage,
});

type UserRow = FunctionReturnType<typeof api.users.list>[number];

const roleItems = ROLES.map((role) => ({
  value: role,
  label: ROLE_LABELS[role],
}));

const roleFilterItems: Array<{ value: Role | "all"; label: string }> = [
  { value: "all", label: "Tous les rôles" },
  ...roleItems,
];

const statusFilterItems: Array<{ value: UserStatus | "all"; label: string }> = [
  { value: "all", label: "Tous les statuts" },
  { value: "active", label: "Actifs" },
  { value: "invited", label: "Invitations en attente" },
  { value: "disabled", label: "Désactivés" },
];

function UsersPage() {
  const users = useQuery(api.users.list);
  const presences = useQuery(api.presences.list);
  const keycloak = useQuery(api.authSettings.keycloak);
  const me = useCurrentUser();
  // Ages and invitation deadlines; presence needs no clock (ADR 0045).
  const now = useNow(60_000);
  const online = new Set(
    activePresences(presences ?? [], null).map(({ userId }) => userId),
  );
  const hash = useLocation({ select: (location) => location.hash });
  const navigate = useNavigate({ from: Route.fullPath });
  const view =
    hash === "keycloak" || hash === "messagerie" ? "settings" : "accounts";
  const [inviting, setInviting] = useState(false);
  const [filter, setFilter] = useState<UserFilter>(NO_FILTER);
  const shown = users?.filter((user) => matchesFilter(user, filter));
  const filtered =
    filter.search.trim() !== "" ||
    filter.role !== "all" ||
    filter.status !== "all";

  return (
    <div className="space-y-6">
      <PageHeader title="Utilisateurs">
        <Button onClick={() => setInviting(true)}>
          <HugeiconsIcon icon={UserAdd01Icon} strokeWidth={2} />
          Inviter un utilisateur
        </Button>
      </PageHeader>
      <UnderlineTabs
        idPrefix="users"
        label="Vue"
        value={view}
        onChange={(next) =>
          void navigate({
            search: true,
            hash:
              next === "settings"
                ? keycloak?.issuer
                  ? "keycloak"
                  : "messagerie"
                : "",
            hashScrollIntoView: false,
            replace: true,
          })
        }
        tabs={[
          { value: "accounts", label: "Comptes", count: users?.length },
          {
            value: "settings",
            label: keycloak?.issuer ? "Keycloak et messagerie" : "Messagerie",
          },
        ]}
      />
      <div
        id="users-panel"
        role="tabpanel"
        aria-labelledby={`users-tab-${view}`}
      >
        <div hidden={view !== "accounts"} className="space-y-4">
          <EmptyRoleMappingNotice />

          {users === undefined || shown === undefined ? (
            <Pending />
          ) : (
            <div className="space-y-3">
              <div className="@container">
                <div className="grid grid-cols-2 gap-2 @2xl:grid-cols-[1fr_10rem_13rem]">
                  <div className="relative col-span-full @2xl:col-span-1">
                    <HugeiconsIcon
                      icon={Search01Icon}
                      size={16}
                      strokeWidth={1.5}
                      className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-foreground"
                    />
                    <Input
                      type="search"
                      aria-label="Rechercher un utilisateur"
                      placeholder="Nom, adresse e-mail ou identifiant"
                      className="pl-8"
                      value={filter.search}
                      onChange={(event) =>
                        setFilter({ ...filter, search: event.target.value })
                      }
                    />
                  </div>
                  <Select
                    items={roleFilterItems}
                    value={filter.role}
                    onValueChange={(role) => {
                      if (role) setFilter({ ...filter, role });
                    }}
                  >
                    <SelectTrigger aria-label="Rôle" className="w-full min-w-0">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {roleFilterItems.map(({ value, label }) => (
                        <SelectItem key={value} value={value}>
                          {label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Select
                    items={statusFilterItems}
                    value={filter.status}
                    onValueChange={(status) => {
                      if (status) setFilter({ ...filter, status });
                    }}
                  >
                    <SelectTrigger
                      aria-label="Statut"
                      className="w-full min-w-0"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {statusFilterItems.map(({ value, label }) => (
                        <SelectItem key={value} value={value}>
                          {label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
              {filtered && shown.length > 0 ? (
                <div className="flex items-center gap-3 text-sm text-muted-foreground">
                  <span aria-live="polite">
                    {shown.length} sur {users.length}
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => setFilter(NO_FILTER)}
                  >
                    Réinitialiser les filtres
                  </Button>
                </div>
              ) : null}
              {shown.length === 0 ? (
                <div className="flex justify-center rounded-lg border border-dashed p-6">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setFilter(NO_FILTER)}
                  >
                    Réinitialiser les filtres
                  </Button>
                </div>
              ) : (
                <ul className="divide-y rounded-lg border bg-card">
                  {shown.map((user) => (
                    <UserItem
                      key={user.id}
                      user={user}
                      isMe={user.id === me?.id}
                      online={online.has(user.id)}
                      now={now}
                      keycloakEnabled={Boolean(keycloak?.issuer)}
                    />
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
        <div hidden={view !== "settings"} className="space-y-6">
          {keycloak?.issuer ? <KeycloakSettings /> : null}
          <TestMail titled={Boolean(keycloak?.issuer)} />
        </div>
      </div>
      <InviteDialog open={inviting} onOpenChange={setInviting} />
    </div>
  );
}

/**
 * On the plan now (presence is per floor, C9), the last sign-in, or how long
 * the invitation link holds.
 */
function Activity({
  user,
  online,
  now,
}: {
  user: UserRow;
  online: boolean;
  now: number;
}) {
  if (online) {
    return (
      <span className="flex items-center gap-1.5">
        <span aria-hidden className="size-2 rounded-full bg-up" />
        Sur le plan
      </span>
    );
  }
  if (user.kind === "invited") {
    // A disabled account's row offers « Réactiver », which comes first.
    if (user.disabled) return null;
    // The query reruns when data changes, not when a link runs out.
    return user.invitationExpiresAt === null ||
      user.invitationExpiresAt <= now ? (
      <span>Aucun lien valable</span>
    ) : (
      <span>
        Lien valable encore{" "}
        <time
          dateTime={new Date(user.invitationExpiresAt).toISOString()}
          title={ageHint(user.invitationExpiresAt, now)}
        >
          {describeUntil(user.invitationExpiresAt, now)}
        </time>
      </span>
    );
  }
  if (user.kind === "awaiting-keycloak") {
    return <span>Première connexion Keycloak attendue</span>;
  }
  return user.lastSignInAt === null ? null : (
    <span>
      Dernière connexion <Time at={user.lastSignInAt} now={now} format="age" />
    </span>
  );
}

function UserItem({
  user,
  isMe,
  online,
  now,
  keycloakEnabled,
}: {
  user: UserRow;
  isMe: boolean;
  online: boolean;
  now: number;
  keycloakEnabled: boolean;
}) {
  const setRole = useOnlineMutation(api.users.setRole);
  const setDisabled = useOnlineMutation(api.users.setDisabled);
  const cancelInvitation = useOnlineMutation(api.users.cancelInvitation);
  const signOutEverywhere = useOnlineMutation(api.users.signOutEverywhere);
  const handOver = useOnlineMutation(api.users.handOverToKeycloak);
  const cancelHandover = useOnlineMutation(api.users.cancelHandover);
  const resend = useAction(api.users.resendInvitation);
  const [confirming, setConfirming] = useState<
    "disable" | "cancel" | "sign-out" | "hand-over" | { role: Role } | null
  >(null);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<{ error: boolean; text: string }>();
  const [roleSaved, flashRoleSaved] = useFlash();

  const run = async (
    change: () => Promise<unknown>,
    done?: string | (() => void),
  ) => {
    setPending(true);
    setNotice(undefined);
    try {
      await change();
      if (typeof done === "string") setNotice({ error: false, text: done });
      else done?.();
    } catch (failure) {
      setNotice({ error: true, text: failureMessage(failure, "admin") });
    } finally {
      setPending(false);
    }
  };

  const changeRole = (role: Role) =>
    void run(() => setRole({ userId: user.id, role }), flashRoleSaved);

  // A Keycloak account's role follows the role mapping at each login, and
  // an admin keeps their own role so the site always has one.
  const roleLock = isMe
    ? "Un autre administrateur doit changer votre rôle."
    : user.kind === "sso"
      ? "Suit la correspondance des rôles Keycloak."
      : user.kind === "awaiting-keycloak"
        ? "Suivra la correspondance des rôles Keycloak."
        : null;

  const roleSelect = (
    <Select
      items={roleItems}
      value={user.role}
      disabled={roleLock !== null || pending}
      onValueChange={(role) => {
        if (!role || role === user.role) return;
        // Admin opens users, sites and integrations: giving or taking it
        // is confirmed.
        if (role === "admin" || user.role === "admin") {
          setConfirming({ role });
        } else changeRole(role);
      }}
    >
      <SelectTrigger aria-label={`Rôle de ${user.name}`} className="w-32">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {roleItems.map(({ value, label }) => (
          <SelectItem key={value} value={value}>
            {label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );

  const confirmation =
    confirming === null
      ? null
      : confirming === "disable"
        ? {
            title: `Désactiver « ${user.name} » ?`,
            text: "Ses sessions se ferment et le compte ne peut plus se connecter.",
            action: "Désactiver",
            destructive: true,
            run: () =>
              void run(() => setDisabled({ userId: user.id, disabled: true })),
          }
        : confirming === "sign-out"
          ? {
              title: `Déconnecter « ${user.name} » partout ?`,
              text: undefined,
              action: "Déconnecter partout",
              destructive: false,
              run: () =>
                void run(async () =>
                  setNotice({
                    error: false,
                    text: sessionsEnded(
                      await signOutEverywhere({ userId: user.id }),
                    ),
                  }),
                ),
            }
          : confirming === "hand-over"
            ? {
                title: `Passer « ${user.name} » sur Keycloak ?`,
                text: "Son mot de passe est supprimé et ses sessions se ferment.",
                action: "Passer sur Keycloak",
                destructive: true,
                run: () => void run(() => handOver({ userId: user.id })),
              }
            : confirming === "cancel"
              ? {
                  title: `Annuler l'invitation de « ${user.name} » ?`,
                  text: "Le compte est supprimé et son lien ne fonctionne plus.",
                  action: "Annuler l'invitation",
                  destructive: true,
                  run: () =>
                    void run(() => cancelInvitation({ userId: user.id })),
                }
              : {
                  title:
                    confirming.role === "admin"
                      ? `Donner le rôle Admin à « ${user.name} » ?`
                      : `Retirer le rôle Admin à « ${user.name} » ?`,
                  text:
                    confirming.role === "admin"
                      ? "Il pourra gérer les utilisateurs, dont les autres administrateurs."
                      : `Il devient ${ROLE_LABELS[confirming.role]}.`,
                  action:
                    confirming.role === "admin"
                      ? "Donner le rôle Admin"
                      : "Retirer le rôle Admin",
                  destructive: false,
                  run: () => changeRole(confirming.role),
                };

  // Rare actions, kept out of the row: only those that apply.
  const moreActions = [
    !user.disabled && (user.kind === "local" || user.kind === "sso")
      ? {
          label: "Déconnecter partout",
          act: () => setConfirming("sign-out"),
        }
      : null,
    keycloakEnabled &&
    !user.disabled &&
    (user.kind === "local" || user.kind === "invited")
      ? {
          label: "Passer ce compte sur Keycloak",
          act: () => setConfirming("hand-over"),
        }
      : null,
    user.kind === "awaiting-keycloak"
      ? {
          label: "Annuler le passage sur Keycloak",
          act: () => void run(() => cancelHandover({ userId: user.id })),
        }
      : null,
  ].filter((action) => action !== null);

  return (
    <li className="flex flex-col gap-3 px-4 py-3 hover:bg-muted lg:flex-row lg:items-center lg:justify-between">
      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{user.name}</span>
          {isMe ? <Badge variant="secondary">Vous</Badge> : null}
          {user.kind === "sso" || user.kind === "awaiting-keycloak" ? (
            <Badge variant="outline">Keycloak</Badge>
          ) : null}
          {user.kind === "invited" ? (
            <Badge variant="outline">Invitation en attente</Badge>
          ) : null}
          {user.disabled ? (
            <Badge variant="destructive">Désactivé</Badge>
          ) : null}
        </div>
        <p className="flex gap-3 text-sm text-muted-foreground">
          <span className="truncate">{user.email}</span>
          {user.username ? (
            <span className="shrink-0">{user.username}</span>
          ) : null}
        </p>
        <p className="text-xs text-muted-foreground empty:hidden">
          <Activity user={user} online={online} now={now} />
        </p>
        {notice ? (
          notice.error ? (
            <FieldError>{notice.text}</FieldError>
          ) : (
            <p role="status" className="text-sm text-muted-foreground">
              {notice.text}
            </p>
          )
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {user.kind === "invited" && !user.disabled ? (
          <Button
            variant="ghost"
            size="sm"
            disabled={pending}
            onClick={() =>
              void run(() => resend({ userId: user.id }), "Invitation renvoyée")
            }
          >
            Renvoyer l'invitation
          </Button>
        ) : null}
        {/* An account that has signed in was used, even without a password
            now: it is disabled, not deleted. */}
        {user.kind === "invited" && user.lastSignInAt === null ? (
          <Button
            variant="ghost"
            size="sm"
            disabled={pending}
            onClick={() => setConfirming("cancel")}
          >
            Annuler l'invitation
          </Button>
        ) : null}
        {isMe ? null : user.disabled ? (
          <Button
            variant="outline"
            size="sm"
            disabled={pending}
            onClick={() =>
              void run(() => setDisabled({ userId: user.id, disabled: false }))
            }
          >
            Réactiver
          </Button>
        ) : (
          <Button
            variant="outline"
            size="sm"
            disabled={pending}
            onClick={() => setConfirming("disable")}
          >
            Désactiver
          </Button>
        )}
        {isMe || moreActions.length === 0 ? null : (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={<Button variant="ghost" size="icon-sm" />}
              aria-label={`Autres actions pour ${user.name}`}
              disabled={pending}
            >
              <HugeiconsIcon icon={MoreHorizontalIcon} strokeWidth={2} />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {moreActions.map(({ label, act }) => (
                <DropdownMenuItem key={label} onClick={act}>
                  {label}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {roleSaved ? (
          <span role="status" className="text-sm text-muted-foreground">
            Enregistré
          </span>
        ) : null}
        {roleLock ? (
          <Tooltip>
            {/* A disabled select gets no pointer events: the wrapper does. */}
            <TooltipTrigger render={<span tabIndex={0} />}>
              {roleSelect}
            </TooltipTrigger>
            <TooltipContent>{roleLock}</TooltipContent>
          </Tooltip>
        ) : (
          roleSelect
        )}
      </div>
      <AlertDialog
        open={confirmation !== null}
        onOpenChange={(open) => {
          if (!open) setConfirming(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirmation?.title}</AlertDialogTitle>
            {confirmation?.text ? (
              <AlertDialogDescription>
                {confirmation.text}
              </AlertDialogDescription>
            ) : null}
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Retour</AlertDialogCancel>
            <AlertDialogAction
              variant={confirmation?.destructive ? "destructive" : "default"}
              onClick={() => {
                confirmation?.run();
                setConfirming(null);
              }}
            >
              {confirmation?.action}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </li>
  );
}

function sessionsEnded(count: number): string {
  if (count === 0) return "Aucune session n'était ouverte.";
  return count === 1 ? "1 session fermée." : `${count} sessions fermées.`;
}

// An empty mapping is easy to miss: every Keycloak account then arrives as
// a Lecteur, which looks like a fault to them.
function EmptyRoleMappingNotice() {
  const settings = useQuery(api.authSettings.keycloak);
  if (
    !settings ||
    settings.issuer === null ||
    settings.editorRole !== null ||
    settings.adminRole !== null
  ) {
    return null;
  }
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border p-3">
      <IconNote icon={Alert02Icon} tone="warning">
        Tous les comptes Keycloak sont Lecteurs
      </IconNote>
      <Link
        to="/admin/users"
        search={true}
        hash="keycloak"
        className="text-sm underline underline-offset-2 hover:text-foreground"
      >
        Choisir les rôles Keycloak
      </Link>
    </div>
  );
}

function KeycloakSettings() {
  const settings = useQuery(api.authSettings.keycloak);
  if (!settings?.issuer) return null;
  return (
    <section id="keycloak" className="space-y-3">
      <h2 className="font-medium">Keycloak</h2>
      <dl className="grid max-w-2xl grid-cols-1 gap-x-6 gap-y-1 text-sm sm:grid-cols-[auto_minmax(0,1fr)]">
        <dt className="text-muted-foreground">Émetteur</dt>
        <dd className="min-w-0">
          <CopyValue value={settings.issuer} label="l'émetteur" />
        </dd>
        {settings.clientId ? (
          <>
            <dt className="text-muted-foreground">Client</dt>
            <dd className="min-w-0">
              <CopyValue value={settings.clientId} label="le client" />
            </dd>
          </>
        ) : null}
        <dt className="text-muted-foreground">Adresse de redirection</dt>
        <dd className="min-w-0">
          <CopyValue
            value={settings.redirectUri}
            label="l'adresse de redirection"
          />
        </dd>
      </dl>
      <RoleMappingForm settings={settings} />
    </section>
  );
}

function RoleMappingForm({
  settings,
}: {
  settings: FunctionReturnType<typeof api.authSettings.keycloak>;
}) {
  const save = useOnlineMutation(api.authSettings.setKeycloakRoleMapping);
  const [editorRole, setEditorRole] = useState(settings.editorRole ?? "");
  const [adminRole, setAdminRole] = useState(settings.adminRole ?? "");
  const [acceptGroups, setAcceptGroups] = useState(settings.acceptGroups);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const [saved, flashSaved] = useFlash();

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setPending(true);
    setError(undefined);
    try {
      await save({ editorRole, adminRole, acceptGroups });
      flashSaved();
    } catch (failure) {
      setError(failureMessage(failure, "admin"));
    } finally {
      setPending(false);
    }
  };

  return (
    <form onSubmit={(event) => void submit(event)} className="max-w-md">
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="keycloak-editor-role">
            Rôle Keycloak des Éditeurs
          </FieldLabel>
          <Input
            id="keycloak-editor-role"
            placeholder="Aucun"
            value={editorRole}
            onChange={(event) => setEditorRole(event.target.value)}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="keycloak-admin-role">
            Rôle Keycloak des Admins
          </FieldLabel>
          <Input
            id="keycloak-admin-role"
            placeholder="Aucun"
            value={adminRole}
            onChange={(event) => setAdminRole(event.target.value)}
          />
        </Field>
        <Field orientation="horizontal">
          <Checkbox
            id="keycloak-accept-groups"
            checked={acceptGroups}
            onCheckedChange={(checked) => setAcceptGroups(checked)}
          />
          <FieldLabel htmlFor="keycloak-accept-groups">
            Accepter aussi les groupes
          </FieldLabel>
        </Field>
        {error ? <FieldError>{error}</FieldError> : null}
        <div className="flex items-center gap-3">
          <Button type="submit" variant="outline" disabled={pending}>
            {pending ? "Enregistrement…" : "Enregistrer"}
          </Button>
          {saved ? (
            <span role="status" className="text-sm text-muted-foreground">
              Enregistré
            </span>
          ) : null}
        </div>
      </FieldGroup>
    </form>
  );
}

/** Titled when it shares its tab with Keycloak's settings. */
function TestMail({ titled }: { titled: boolean }) {
  const send = useAction(api.users.sendTestMail);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<{ error: boolean; text: string }>();

  const submit = async () => {
    setPending(true);
    setNotice(undefined);
    try {
      const to = await send({});
      setNotice({ error: false, text: `Envoyé à ${to}` });
    } catch (failure) {
      setNotice({ error: true, text: failureMessage(failure, "admin") });
    } finally {
      setPending(false);
    }
  };

  return (
    <section
      id="messagerie"
      className="space-y-2 not-first:border-t not-first:pt-6"
    >
      {titled ? <h2 className="font-medium">Messagerie</h2> : null}
      <Button
        variant="outline"
        disabled={pending}
        onClick={() => void submit()}
      >
        <HugeiconsIcon icon={MailSend01Icon} strokeWidth={2} />
        {pending ? "Envoi…" : "M'envoyer un e-mail de test"}
      </Button>
      {notice ? (
        notice.error ? (
          <FieldError>{notice.text}</FieldError>
        ) : (
          <p role="status" className="text-sm text-muted-foreground">
            {notice.text}
          </p>
        )
      ) : null}
    </section>
  );
}

function InviteDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const invite = useAction(api.users.invite);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [username, setUsername] = useState("");
  const [role, setRole] = useState<Role>("reader");
  const [error, setError] = useState<{
    field: InvitationField | null;
    text: string;
  } | null>(null);
  const [pending, setPending] = useState(false);

  const close = (next: boolean) => {
    onOpenChange(next);
    if (!next) {
      setName("");
      setEmail("");
      setUsername("");
      setRole("reader");
      setError(null);
    }
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const fields = {
      name: name.trim(),
      email: email.trim().toLowerCase(),
      username: username.trim() || undefined,
    };
    const problem = invitationProblem(fields);
    if (problem) {
      setError({ field: problem.field, text: problem.message });
      document.getElementById(`invite-${problem.field}`)?.focus();
      return;
    }
    setPending(true);
    setError(null);
    try {
      await invite({ ...fields, role });
      close(false);
      // The new row shows the account, not that the mail left.
      toast.success(`Invitation envoyée à ${fields.email}.`);
    } catch (failure) {
      setError({ field: null, text: failureMessage(failure, "admin") });
    } finally {
      setPending(false);
    }
  };

  const dirty = name !== "" || email !== "" || username !== "";

  const field = (
    key: InvitationField,
    label: string,
    value: string,
    set: (value: string) => void,
    more: { type?: string; autoFocus?: boolean; hint?: string } = {},
  ) => {
    const invalid = error?.field === key;
    return (
      <Field data-invalid={invalid}>
        <FieldLabel htmlFor={`invite-${key}`}>{label}</FieldLabel>
        <Input
          id={`invite-${key}`}
          type={more.type}
          value={value}
          autoFocus={more.autoFocus}
          autoComplete="off"
          aria-invalid={invalid}
          aria-describedby={invalid ? `invite-${key}-error` : undefined}
          onChange={(event) => {
            set(event.target.value);
            setError(null);
          }}
        />
        {invalid ? (
          <FieldError id={`invite-${key}-error`}>{error.text}</FieldError>
        ) : more.hint ? (
          <FieldDescription>{more.hint}</FieldDescription>
        ) : null}
      </Field>
    );
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next, details) => {
        // A click beside a filled-in form is more often a slip than a "no".
        if (!next && details.reason === "outside-press" && dirty) return;
        close(next);
      }}
    >
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
        {/* The form checks itself, so its errors read in French. */}
        <form noValidate onSubmit={(event) => void submit(event)}>
          <DialogHeader>
            <DialogTitle>Inviter un utilisateur</DialogTitle>
          </DialogHeader>
          <FieldGroup className="gap-4 py-4 [&>[data-slot=field]]:gap-1.5">
            {field("name", "Nom", name, setName, { autoFocus: true })}
            {field("email", "Adresse e-mail", email, setEmail, {
              type: "email",
            })}
            {field("username", "Identifiant", username, setUsername, {
              hint: "Facultatif",
            })}
            <Field>
              <FieldLabel htmlFor="invite-role">Rôle</FieldLabel>
              <Select
                items={roleItems}
                value={role}
                onValueChange={(next) => {
                  if (next) setRole(next);
                }}
              >
                <SelectTrigger id="invite-role" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {roleItems.map(({ value, label }) => (
                    <SelectItem key={value} value={value}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            {error?.field === null ? (
              <FieldError>{error.text}</FieldError>
            ) : null}
          </FieldGroup>
          <DialogFooter>
            <Button type="submit" disabled={pending}>
              {pending ? "Envoi…" : "Envoyer l'invitation"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
