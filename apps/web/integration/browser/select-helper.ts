import { expect, type Locator, type Page } from "@playwright/test";

export async function chooseSelectOption(page: Page, trigger: Locator, optionName: string): Promise<void> {
  await trigger.click();
  await page.getByRole("option", { name: optionName, exact: true }).click();
  await expect(trigger).toContainText(optionName);
}
