import { expect, type Locator, type Page } from "@playwright/test";

export async function chooseSelectOption(page: Page, trigger: Locator, optionName: string): Promise<void> {
  await trigger.click();
  // Base UI keeps a closed popup mounted, so a page-wide option lookup can
  // resolve to a hidden row belonging to a select that was used earlier and
  // offers the same option text — and a `visible` filter races the previous
  // popup's close animation. `aria-controls` names this trigger's own popup,
  // which is the only unambiguous scope.
  await expect(trigger).toHaveAttribute("aria-controls", /.+/);
  const popupId = await trigger.getAttribute("aria-controls");
  const popup = page.locator(`[id="${popupId}"]`);
  await popup.getByRole("option", { name: optionName, exact: true }).click();
  await expect(trigger).toContainText(optionName);
}
