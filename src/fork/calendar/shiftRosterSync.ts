import { msg } from "@lingui/core/macro";
import { displayError } from "../../i18n/runtime";
import { Notice, requestUrl, type RequestUrlParam } from "obsidian";
import { processVaultFrontMatter } from "../../core/VaultMutationService";
import type TaskNotesPlugin from "../../main";
import { getStableGoogleEventId } from "./eventShape";
import { planShiftRoster } from "./shiftRoster";

type Plan = ReturnType<typeof planShiftRoster>;
type Request = (args: RequestUrlParam) => Promise<{ status: number; json: unknown }>;
type Remote = {
	status?: string;
	etag?: string;
	extendedProperties?: { private?: Record<string, string> };
};

const DEFAULT_HOLIDAY_NAMES = ["설날", "추석"];

// Pause days come from a Google holiday calendar (exact title match), so no
// date list is kept by hand. Years without any holiday entry mean the feed does
// not cover the range yet; failing is safer than silently skipping no pauses.
export async function fetchHolidayDates(
	raw: Record<string, unknown>, request: Request
): Promise<string[]> {
	const calendar = raw.holidayCalendar;
	if (typeof calendar !== "string" || !calendar.trim()) return [];
	const names = Array.isArray(raw.holidayNames) && raw.holidayNames.length
		? raw.holidayNames.map(String) : DEFAULT_HOLIDAY_NAMES;
	const start = String(raw.start), until = String(raw.until);
	const base = "https://www.googleapis.com/calendar/v3/calendars/" +
		encodeURIComponent(calendar.trim()) + "/events";
	const found = new Set<string>(), years = new Set<string>();
	let pageToken = "";
	do {
		const query = "?singleEvents=true&maxResults=2500&timeZone=Asia%2FSeoul&timeMin=" +
			encodeURIComponent(start + "T00:00:00+09:00") + "&timeMax=" +
			encodeURIComponent(until + "T23:59:59+09:00") +
			(pageToken ? "&pageToken=" + encodeURIComponent(pageToken) : "");
		const response = await request({ url: base + query, method: "GET" });
		if (response.status !== 200) throw new Error("공휴일 캘린더를 읽지 못했습니다. HTTP " + response.status);
		const body = response.json as { items?: { summary?: string; start?: { date?: string } }[]; nextPageToken?: string };
		for (const item of body.items ?? []) {
			const date = item.start?.date;
			if (!date) continue;
			years.add(date.slice(0, 4));
			if (item.summary && names.includes(item.summary)) found.add(date);
		}
		pageToken = body.nextPageToken ?? "";
	} while (pageToken);
	for (let year = +start.slice(0, 4); year <= +until.slice(0, 4); year++) {
		if (!years.has(String(year))) throw new Error("공휴일 캘린더에 " + year + "년 일정이 없습니다.");
	}
	return [...found].filter(date => date >= start && date <= until).sort();
}

type Listed = {
	id: string; etag?: string; start?: { dateTime?: string };
	extendedProperties?: { private?: Record<string, string> };
};

// Each working day is its own Google event, tagged with a private `rosterKey`
// (shift + date) and the roster's set id. The calendar is listed once and diffed:
// missing days are inserted, changed ones patched, and days that left the plan
// (from yesterday on) are deleted. Past days are never touched. Ids are
// deterministic so two devices cannot insert the same day twice; Google keeps
// deleted ids, so a day that returns after deletion uses the next free id.
export async function reconcileShiftRoster(
	plan: Plan, calendarId: string, request: Request, current: () => boolean, pauseMs = 0
): Promise<void> {
	const endpoint = "https://www.googleapis.com/calendar/v3/calendars/" +
		encodeURIComponent(calendarId) + "/events";
	const setId = await getStableGoogleEventId("shiftRoster/" + plan.id, calendarId);
	const remote = new Map<string, Listed>();
	let pageToken = "";
	do {
		const response = await request({
			url: endpoint + "?maxResults=2500&privateExtendedProperty=" + encodeURIComponent("tasknotesRosterSet=" + setId) +
				(pageToken ? "&pageToken=" + encodeURIComponent(pageToken) : ""),
			method: "GET",
		});
		if (response.status !== 200) throw new Error("Google HTTP " + response.status);
		const body = response.json as { items?: Listed[]; nextPageToken?: string };
		for (const item of body.items ?? []) {
			const key = item.extendedProperties?.private?.rosterKey;
			if (key) remote.set(key, item);
		}
		pageToken = body.nextPageToken ?? "";
	} while (pageToken);

	const write = async (args: RequestUrlParam, accept: number[] = []) => {
		if (!current()) throw new Error("교대표가 변경되었습니다.");
		const result = await request(args);
		if (pauseMs) await new Promise(resolve => window.setTimeout(resolve, pauseMs));
		if ((result.status < 200 || result.status >= 300) && !accept.includes(result.status)) {
			throw new Error("Google HTTP " + result.status);
		}
		return result;
	};

	// Series from the earlier recurring design (RDATE events) are removed once.
	for (const shift of ["주", "야"]) {
		for (let part = 0; part < 16 && current(); part++) {
			const owner = await getStableGoogleEventId(
				"shiftRoster/" + plan.id + "/" + shift + (part ? "/" + part : ""), calendarId
			);
			const old = await request({ url: endpoint + "/" + owner, method: "GET" });
			const body = old.json as { status?: string; extendedProperties?: { private?: Record<string, string> } };
			if (old.status === 200 && body.status !== "cancelled" && body.extendedProperties?.private?.tasknotesRoster === owner) {
				await write({ url: endpoint + "/" + owner, method: "DELETE" });
			}
		}
	}

	const planned = new Set(plan.days.map(day => day.key));
	for (const day of plan.days) {
		const existing = remote.get(day.key);
		const revision = await getStableGoogleEventId(JSON.stringify(day.event), setId);
		if (existing?.extendedProperties?.private?.revision === revision) continue;
		const properties = { ...existing?.extendedProperties?.private, tasknotesRosterSet: setId, rosterKey: day.key, revision };
		if (existing) {
			await write({
				url: endpoint + "/" + existing.id, method: "PATCH",
				headers: existing.etag ? { "If-Match": existing.etag } : {},
				contentType: "application/json",
				body: JSON.stringify({ ...day.event, extendedProperties: { private: properties } }),
			});
			continue;
		}
		for (let generation = 0; generation < 5; generation++) {
			const id = await getStableGoogleEventId(day.key + (generation ? "/" + generation : ""), setId);
			const result = await write({
				url: endpoint, method: "POST", contentType: "application/json",
				body: JSON.stringify({ ...day.event, id, extendedProperties: { private: properties } }),
			}, [409]);
			if (result.status !== 409) break;
			if (generation === 4) throw new Error("Google 일정 ID가 계속 겹칩니다.");
		}
	}
	for (const [key, item] of remote) {
		if (!planned.has(key) && key.slice(1) >= plan.from) {
			await write({ url: endpoint + "/" + item.id, method: "DELETE" }, [404, 410]);
		}
	}
}

// One worker serializes edits. Unfinished writes are retried; reopening the
// vault also reconciles every enabled roster, including partially saved ones.
export function registerShiftRosters(plugin: TaskNotesPlugin): void {
	const { vault, metadataCache } = plugin.app;
	const pending = new Set<string>();
	const errors = new Map<string, string>();
	let stopped = false;
	let running = false;
	let timer: number | undefined;
	const read = (path: string) => metadataCache.getCache(path)?.frontmatter?.shiftRoster;
	const enabled = (value: unknown): boolean =>
		!!value && typeof value === "object" && "enabled" in value && value.enabled === true;
	const schedule = (delay: number) => {
		window.clearTimeout(timer);
		if (!stopped) timer = window.setTimeout(() => void run(), delay);
	};
	async function run() {
		if (stopped || running) return;
		if (!plugin.settings.googleCalendarExport.enabled) {
			if (pending.size) schedule(60_000);
			return;
		}
		running = true;
		try {
			for (const path of [...pending]) {
				if (stopped) break;
				pending.delete(path);
				const raw = read(path) as Record<string, unknown>;
				if (!enabled(raw)) continue;
				const snapshot = JSON.stringify(raw);
				const current = () => !stopped && plugin.settings.googleCalendarExport.enabled &&
					JSON.stringify(read(path)) === snapshot;
				try {
					const generation = plugin.oauthService.getConnectionGeneration("google");
					const send: Request = async args => {
						const token = await plugin.oauthService.getValidToken("google", generation);
						if (!current()) throw new Error("교대표가 변경되었습니다.");
						return requestUrl({ ...args, throw: false,
							headers: { ...args.headers, Authorization: "Bearer " + token } });
					};
					const manual = Array.isArray(raw.holidays) ? raw.holidays : [];
					const fetched = await fetchHolidayDates(raw, send);
					const plan = planShiftRoster({ ...raw, holidays: [...new Set([...manual, ...fetched])] });
					const copies = vault.getMarkdownFiles().filter(f => {
						const value = read(f.path);
						return enabled(value) && value.id === plan.id &&
							value.calendar === plan.calendar;
					});
					if (copies.length !== 1) throw new Error("같은 교대표 ID가 두 노트에 있습니다.");
					const matches = plugin.ownGoogleCalendarService.getAvailableCalendars()
						.filter(c => c.id === plan.calendar || c.summary === plan.calendar);
					if (matches.length !== 1 || matches[0].canWrite === false) {
						throw new Error("쓰기 가능한 대상 캘린더를 확인하세요.");
					}
					// Keep the remote identity across file renames and reject accidental
					// retargeting rather than leaving an old copy on the previous calendar.
					const binding = await getStableGoogleEventId(plan.id, matches[0].id);
					const file = vault.getFileByPath(path);
					if (!file || !current()) continue;
					if (metadataCache.getFileCache(file)?.frontmatter?.shiftRosterBinding !== binding) {
						await processVaultFrontMatter(plugin.app, file, fm => {
							if (JSON.stringify(fm.shiftRoster) !== snapshot) throw new Error("교대표가 변경되었습니다.");
							if (fm.shiftRosterBinding && fm.shiftRosterBinding !== binding) {
								throw new Error("등록된 교대표의 id 또는 대상 캘린더가 바뀌었습니다.");
							}
							fm.shiftRosterBinding = binding;
						});
					}
					await reconcileShiftRoster(plan, matches[0].id, send, current, 150);
					errors.delete(path);
				} catch (error) {
					const message = displayError(error);
					if (current() && errors.get(path) !== message) {
						new Notice(plugin.i18n.translate(
							msg({ message: "Failed to sync task to Google Calendar: {message}", context: "settings.integrations.googleCalendarExport.notices.syncFailed" }),
							{ message: path + "\n" + message }
						));
						errors.set(path, message);
					}
					pending.add(path);
				}
			}
		} finally {
			running = false;
			if (pending.size) schedule(30_000);
		}
	}
	const queue = (path: string) => {
		if (enabled(read(path))) {
			pending.add(path);
			schedule(1500);
		}
	};
	plugin.registerEvent(metadataCache.on("changed", file => queue(file.path)));
	for (const file of vault.getMarkdownFiles()) queue(file.path);
	// The plan only covers a window of days ahead, so re-plan every few hours to roll it forward.
	plugin.registerInterval(window.setInterval(() => {
		for (const file of vault.getMarkdownFiles()) queue(file.path);
	}, 6 * 3_600_000));
	plugin.register(() => { stopped = true; window.clearTimeout(timer); });
}
