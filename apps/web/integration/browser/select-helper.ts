import { expect, type Locator, type Page } from "@playwright/test";

export async function chooseSelectOption(page: Page, trigger: Locator, optionName: string | RegExp): Promise<void> {
  await trigger.click();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  // Base UI keeps a closed popup mounted, so a page-wide option lookup can
  // resolve to a hidden row belonging to a select that was used earlier and
  // offers the same option text — and a `visible` filter races the previous
  // popup's close animation. `aria-controls` names this trigger's own popup,
  // which is the only unambiguous scope.
  let popupId: string | null = null;
  await expect.poll(async () => {
    popupId = await trigger.getAttribute("aria-controls");
    return popupId;
  }).toBeTruthy();
  const popup = page.locator(`[id="${popupId}"]`);
  await popup.getByRole("option", { name: optionName, exact: typeof optionName === "string" }).click();
  await expect(trigger).toContainText(optionName);
}
