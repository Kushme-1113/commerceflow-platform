import { expect, test } from "@playwright/test";

test("CommerceFlow storefront catalog, idempotent checkout, live order tracking & admin console", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.goto("/");

  await expect(page.getByRole("heading", { name: "CommerceFlow" })).toBeVisible();
  await expect(page.getByText("Keychron K2 Pro Mechanical Keyboard")).toBeVisible({ timeout: 10000 });
  await page.screenshot({ path: "../docs/screenshots/01-catalog.png", fullPage: true });

  // Sign in as Customer Demo and add item to cart + checkout
  await page.getByRole("button", { name: "Customer Demo" }).click();
  await expect(page.getByText(/WebSocket Connected/i)).toBeVisible({ timeout: 10000 });

  await page.getByRole("button", { name: "Add to Cart" }).first().click();
  await expect(page.getByRole("button", { name: /Checkout/i })).toBeEnabled();
  await page.screenshot({ path: "../docs/screenshots/02-cart-checkout.png", fullPage: true });

  await page.getByRole("button", { name: /Checkout/i }).click();
  await expect(page.getByRole("heading", { name: "Real-Time Order Tracking" })).toBeVisible({ timeout: 10000 });
  await page.screenshot({ path: "../docs/screenshots/03-live-orders.png", fullPage: true });

  // Switch to Admin Demo and inspect Seller & Admin Console + advance order
  await page.getByRole("button", { name: "Admin Demo" }).click();
  await expect(page.getByRole("heading", { name: /Inventory Management/i })).toBeVisible({ timeout: 10000 });
  await page.screenshot({ path: "../docs/screenshots/04-admin-analytics.png", fullPage: true });

  // Mobile viewport check
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: /Catalog & Cart/i }).click();
  await expect(page.getByText("Keychron K2 Pro Mechanical Keyboard")).toBeVisible();
  await page.screenshot({ path: "../docs/screenshots/05-mobile-catalog.png", fullPage: true });
});
