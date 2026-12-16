import { expect, test } from "@playwright/test";
import { expectNoHorizontalOverflow, supabaseAuthStorageKey } from "./helpers";

const user = { id: "00000000-0000-0000-0000-000000000020", email: "member@example.test" };
const profile = { ...user, username: "test-member", full_name: "Test Member", member_status: "active" };
const url = "https://example.com/community-resources";
const description = [
  "The community has been collecting stories about local climate action. ".repeat(10).trim(),
  `Resources are available at ${url}`,
  "Closing paragraph with the full community update.",
].join("\n\n");
const post = {
  id: "00000000-0000-0000-0000-000000000021",
  title: "Community update",
  description,
  user_id: user.id,
  user: profile,
  created_at: "2026-07-22T00:00:00Z",
  updated_at: "2026-07-22T00:00:00Z",
  type: "text",
};

for (const width of [390, 1280]) {
  test(`opens a full community post at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(({ user, key }) => localStorage.setItem(key, JSON.stringify({
      access_token: "test-access-token",
      refresh_token: "test-refresh-token",
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      user,
    })), { user, key: supabaseAuthStorageKey() });
    await page.route("**/auth/v1/user", (route) => route.fulfill({ json: user }));
    await page.route("**/rest/v1/**", (route) => {
      const requestUrl = new URL(route.request().url());
      if (requestUrl.pathname.endsWith("/profiles")) return route.fulfill({ json: profile });
      if (requestUrl.pathname.endsWith("/posts")) {
        return route.fulfill({ json: requestUrl.searchParams.has("id") ? post : [post] });
      }
      return route.fulfill({ json: requestUrl.pathname.includes("/rpc/") ? false : [] });
    });

    await page.goto("/community");
    await expect(page.locator("p.line-clamp-3").filter({ hasText: "Closing paragraph" })).toBeVisible();
    await page.getByRole("link", { name: "Read More" }).click();
    await expect(page).toHaveURL(new RegExp(`/community/post/${post.id}$`));
    const body = page.locator("main p").filter({ hasText: "Closing paragraph" });
    await expect(body).toHaveCSS("white-space", "pre-wrap");
    await expect(body).not.toHaveClass(/line-clamp/);
    expect(await body.textContent()).toBe(description);
    await expect(body.getByRole("link")).toHaveAttribute("href", url);
    await expect(page.getByRole("heading", { name: "Comments (0)" })).toBeVisible();
    await expectNoHorizontalOverflow(page);
  });
}
