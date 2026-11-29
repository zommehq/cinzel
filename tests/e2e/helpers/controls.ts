import { expect, type Locator, type Page } from "@playwright/test"

/**
 * Ticks a checkbox and waits for it to show as checked. Base UI checkboxes
 * (`role="checkbox"` on a span) are controlled: the state follows the app's
 * own update (a URL change, a write), a render later, so Playwright's
 * `.check()` — which reads the state right after the click — reports "did not
 * change its state". The wait is the confirmation `.check()` asks for.
 */
export async function checkAndConfirm(checkbox: Locator): Promise<void> {
  await checkbox.click()
  await expect(checkbox).toBeChecked()
}

/** The list row of a label in the label picker (a listbox option). */
export function labelOption(page: Page, name: string): Locator {
  return page.getByRole("option", { exact: true, name })
}

/**
 * The checkbox inside a label's row. The picker exposes it with the label's
 * accessible name (`aria-labelledby` on the row's text), so the role query
 * carries the name: a checkbox without it is a regression the helper must
 * fail on.
 */
export function labelCheckbox(page: Page, name: string): Locator {
  return page.getByRole("checkbox", { name, exact: true })
}
