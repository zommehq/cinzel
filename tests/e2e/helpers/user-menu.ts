import { expect, type Page } from "@playwright/test"

/**
 * Signs out through the user menu at the foot of the sidebar: the menu
 * trigger is the `user-menu` button, "Sair" is one of its items. The sign-out
 * lands on `/sign-in` after a full reload.
 */
export async function signOutFromUserMenu(page: Page): Promise<void> {
  await page.getByTestId("user-menu").click()
  await page.getByRole("menuitem", { name: "Sair" }).click()
  await expect(page).toHaveURL(/\/sign-in$/)
  // The sign-out is a full reload: wait for hydration so the next typing is
  // not lost to a document that has not settled.
  await page.locator("html[data-hydrated]").waitFor()
}

/**
 * An item of the workspace switcher by the workspace name it contains: the
 * item also carries the avatar initials and the slug shortcut, so the
 * accessible name is longer than the workspace's.
 */
export function workspaceMenuItem(page: Page, name: string) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return page.getByRole("menuitem", {
    name: new RegExp(`(^|\\s)${escaped}(\\s|$)`),
  })
}

/**
 * The settings modal (`?settings=<section>` over the current page). Its
 * sections, nav and close button live in this dialog; the page behind stays
 * rendered but inert.
 */
export function settingsDialog(page: Page) {
  return page.getByTestId("settings-dialog")
}

/**
 * Opens settings through the user menu's "Perfil" item (the sidebar has no
 * settings link; workspace settings live in the switcher). Opens the modal
 * on the profile section, whose nav reaches every section.
 */
export async function openSettingsFromUserMenu(page: Page): Promise<void> {
  await page.getByTestId("user-menu").first().click()
  await page.getByRole("menuitem", { name: "Perfil" }).click()
  await expect(page).toHaveURL(/[?&]settings=profile(&|$)/)
  await expect(settingsDialog(page)).toBeVisible()
}

/**
 * Closes the settings modal through its close button: the `settings`
 * search param goes away and the page behind is interactive again.
 */
export async function closeSettings(page: Page): Promise<void> {
  await settingsDialog(page)
    .getByRole("button", { exact: true, name: "Fechar" })
    .last()
    .click()
  await expect(settingsDialog(page)).toHaveCount(0)
  await expect(page).not.toHaveURL(/[?&]settings=/)
}
