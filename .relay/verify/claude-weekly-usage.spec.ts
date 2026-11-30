import { expect, test, type Page } from "@playwright/test";

// The verification box has no Claude subscription token or Docker, so the Claude quota request is
// answered with the shapes the server now returns (see claudeUsage.ts / providerControl.ts; the
// server side is covered by src/server/__tests__/claude-usage.test.ts).
test.use({ video: "on", viewport: { width: 1280, height: 900 } });

const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();

const fromUsageEndpoint = () => ({
  providerId: "claude",
  displayName: "Claude Code",
  cached: false,
  status: "available",
  source: "api",
  fetchedAt: new Date().toISOString(),
  tier: null,
  summaryNote: "From Anthropic's plan usage endpoint (no model tokens used).",
  groups: [
    {
      id: "claude-plan",
      name: "Claude plan",
      models: [],
      buckets: [
        { id: "claude-five-hour", label: "5-hour limit", window: "5h", windowLabel: "5h", remainingFraction: 0.05, usedValue: 95, limitValue: 100, unit: "%", resetAt: inHours(1) },
        { id: "claude-seven-day", label: "Weekly · all models", window: "weekly", windowLabel: "Weekly", remainingFraction: 0.685, usedValue: 31.5, limitValue: 100, unit: "%", resetAt: inHours(85) }
      ]
    }
  ]
});

const fromLiveTurnsOnly = () => ({
  providerId: "claude",
  displayName: "Claude Code",
  cached: false,
  status: "available",
  source: "api",
  fetchedAt: new Date().toISOString(),
  summaryNote: "Showing limits reported during recent turns instead.",
  groups: [
    {
      id: "live-rate-limits",
      name: "Reported during recent turns",
      description:
        "Claude reports only the window closest to its limit during a turn; the weekly window shows here once Claude reports it.",
      models: [],
      buckets: [
        { id: "live-5-hour-limit", label: "5-hour limit", window: "5h", windowLabel: "5h", remainingFraction: 0.05, usedValue: 95, limitValue: 100, unit: "%", resetAt: inHours(1) }
      ]
    }
  ]
});

async function openUsage(page: Page, body: () => unknown, groupId: string) {
  await page.route("**/api/providers/claude/quota**", (route) => route.fulfill({ json: body() }));
  await page.goto("/");
  await page.getByRole("button", { name: "Provider" }).click();
  await page.getByRole("tab", { name: "Usage" }).click();
  const claude = page.locator(`[data-quota-group="${groupId}"]`);
  await expect(claude).toBeVisible();
  return claude;
}

test("Claude usage shows the weekly window from the plan usage endpoint", async ({ page }) => {
  const claude = await openUsage(page, fromUsageEndpoint, "claude-plan");
  await expect(claude.getByText("Claude plan")).toBeVisible();
  await expect(claude.getByText("5% remaining")).toBeVisible();
  await expect(claude.getByText("69% remaining")).toBeVisible();
  await expect(claude.getByText(/weekly/i).first()).toBeVisible();
  await claude.scrollIntoViewIfNeeded();
  await page.screenshot({ path: test.info().outputPath("claude-usage-weekly.png") });
  await claude.screenshot({ path: test.info().outputPath("claude-usage-weekly-card.png") });
});

test("Claude usage explains a missing weekly window when only turns reported limits", async ({ page }) => {
  const claude = await openUsage(page, fromLiveTurnsOnly, "live-rate-limits");
  await expect(claude.getByText("Reported during recent turns")).toBeVisible();
  await expect(claude.getByText(/weekly window shows here once Claude reports it/)).toBeVisible();
  await claude.scrollIntoViewIfNeeded();
  await page.screenshot({ path: test.info().outputPath("claude-usage-live-turns-hint.png") });
});
