import type { DescriptorSelector } from "@/lib/db/metadata-types";

// Use the same payload in the walkthrough, test sender and producer instructions.
export const checkoutEvent = { eventName: "checkout.completed", amount: 42.5, region: "us" };
export const checkoutJson = JSON.stringify(checkoutEvent, null, 2);
export const checkoutRule: DescriptorSelector = {
  path: "eventName",
  expected: { type: "string", value: checkoutEvent.eventName },
};
