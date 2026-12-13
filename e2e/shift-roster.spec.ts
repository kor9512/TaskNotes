import { test, expect } from "@playwright/test";
import { launchObsidian, closeObsidian } from "./obsidian";

test("a roster note is picked up and a saved correction retries the export", async () => {
	const app = await launchObsidian();
	try {
		const page = app.page;
		// The isolated vault has no Google credentials. Exercise note discovery and
		// calendar selection, stopping at the token boundary before any HTTP call.
		await page.evaluate(async () => {
			const app = (window as any).app, plugin = app.plugins.plugins.tasknotes;
			plugin.settings.googleCalendarExport.enabled = true;
			plugin.ownGoogleCalendarService.getAvailableCalendars = () => [{ id: "fixture", summary: "Sandbox" }];
			plugin.oauthService.getValidToken = async () => { throw new Error("roster-fixture-ready"); };
			await app.vault.create("shift-roster-test.md", [
				"---", "shiftRoster:", "  enabled: true", "  id: fixture", "  calendar: Sandbox",
				'  start: "2026-12-12"', '  until: "2027-12-31"', "  pattern: invalid",
				'  holidays: ["2027-02-07", "2027-09-15"]', "---", ""
			].join("\n"));
		});
		await expect(page.locator(".notice").filter({ hasText: "holidays" }).first()).toBeVisible({ timeout: 20_000 });
		await page.evaluate(async () => {
			const app = (window as any).app;
			await app.vault.process(app.vault.getFileByPath("shift-roster-test.md"),
				(text: string) => text.replace("pattern: invalid", "pattern: 야야비비주주"));
		});
		await expect(page.locator(".notice").filter({ hasText: "roster-fixture-ready" }).first()).toBeVisible({ timeout: 20_000 });
	} finally {
		try {
			await app.page.evaluate(async () => {
				const vault = (window as any).app.vault;
				const file = vault.getFileByPath("shift-roster-test.md");
				if (file) await vault.delete(file);
			});
		} finally {
			await closeObsidian(app);
		}
	}
});
