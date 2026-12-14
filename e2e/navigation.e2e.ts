import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { DEV_ACCOUNTS, DEV_PASSWORD } from "../src/dev-seed/accounts";

async function signIn(page: Page, role: "admin" | "reader") {
  const account = DEV_ACCOUNTS.find((candidate) => candidate.role === role);
  await page.goto("/");
  await page.getByLabel("Identifiant ou e-mail").fill(account?.username ?? "");
  await page.getByLabel("Mot de passe", { exact: true }).fill(DEV_PASSWORD);
  await page.getByRole("button", { name: "Se connecter" }).click();
  await expect(
    page.getByRole("button", { name: "Bâtiment A", exact: true }),
  ).toBeVisible();
}

test("site settings, users and inventory keep the same navigation and site", async ({
  page,
}) => {
  await signIn(page, "admin");
  const pages = page.getByRole("navigation", { name: "Pages" });
  const admin = page.getByRole("navigation", { name: "Administration" });
  const current = page.locator('nav a[aria-current="page"]');
  await expect(current).toHaveText("Plan");
  await page.getByRole("link", { name: /Paramètres du site/ }).click();
  await expect(current).toHaveText("Sites");
  await admin.getByRole("link", { name: "Utilisateurs" }).click();
  await page
    .getByRole("searchbox", { name: "Rechercher un utilisateur" })
    .fill("lecteur");
  await expect(page.getByText("Éditeur Démo", { exact: true })).toBeHidden();
  await page.getByRole("tab", { name: /Messagerie/i }).click();
  await expect(
    page.getByRole("button", { name: "M'envoyer un e-mail de test" }),
  ).toBeVisible();
  await page.getByRole("tab", { name: /Comptes/ }).click();
  await expect(page.getByRole("searchbox")).toHaveValue("lecteur");
  await pages.getByRole("link", { name: "Inventaire" }).click();
  await expect(current).toHaveText("Inventaire");
  await expect(page).toHaveURL(/site=site(%3A|:)demo/);
  await page.getByRole("button", { name: /Hors plan/ }).click();
  await page.getByRole("button", { name: "Réinitialiser les filtres" }).click();
  await expect(
    page.getByRole("button", { name: "sw-demo-coeur", exact: true }),
  ).toBeVisible();
  await pages.getByRole("link", { name: "Historique" }).click();
  await expect(current).toHaveText("Historique");
  await pages.getByRole("link", { name: "Plan", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Bâtiment A", exact: true }),
  ).toBeVisible();
});

test("a reader can navigate on a phone without edit or admin actions", async ({
  page,
}) => {
  await signIn(page, "reader");
  await page.setViewportSize({ width: 390, height: 844 });
  const open = page.getByRole("button", {
    name: "Afficher le panneau latéral",
  });
  await open.click();
  const panel = page.getByRole("dialog", { name: "Panneau latéral" });
  await expect(panel.getByRole("link", { name: "Historique" })).toHaveCount(0);
  await expect(
    panel.getByRole("navigation", { name: "Administration" }),
  ).toHaveCount(0);
  await panel.getByRole("link", { name: "Inventaire" }).click();
  await expect(page.getByRole("heading", { name: "Inventaire" })).toBeVisible();
  await expect(panel).toBeHidden();
  await expect(
    page.getByRole("button", { name: "Créer un équipement" }),
  ).toHaveCount(0);
  await open.click();
  await panel.getByRole("link", { name: "Plan", exact: true }).click();
  await expect(page.getByText("Lecture seule", { exact: true })).toBeVisible();
  await expect(panel).toBeHidden();
});
