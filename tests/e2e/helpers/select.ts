import type { Locator } from "@playwright/test"

/**
 * Picks an option of a shadcn/Base UI Select: the trigger is the combobox,
 * the options render in a portal under `<body>` once it opens.
 */
export async function chooseOption(
  combobox: Locator,
  label: string,
): Promise<void> {
  await combobox.click()
  await combobox
    .page()
    .getByRole("option", { exact: true, name: label })
    .click()
}
