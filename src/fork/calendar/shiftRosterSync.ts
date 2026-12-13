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

// A deterministic id prevents duplicate inserts across devices. Google retains
// deleted ids, so a shift removed and later reintroduced uses the next free id.
export async function reconcileShiftRoster(
	plan: Plan, calendarId: string, request: Request, current: () => boolean
): Promise<void> {
	const endpoint = "https://www.googleapis.com/calendar/v3/calendars/" +
		encodeURIComponent(calendarId) + "/events";
	for (const { shift, part, event } of plan.series) {
		// Part 0 keeps the original seed so a roster uploaded before splitting keeps its ids.
		const owner = await getStableGoogleEventId(
			"shiftRoster/" + plan.id + "/" + shift + (part ? "/" + part : ""), calendarId
		);
		const signature = event ? await getStableGoogleEventId(JSON.stringify(event), owner) : "";
		for (let generation = 0; current(); generation++) {
			const id = generation === 0 ? owner : await getStableGoogleEventId(String(generation), owner);
			const url = endpoint + "/" + id;
			const response = await request({ url, method: "GET" });
			const remote = response.status === 200 ? response.json as Remote : undefined;
			if (response.status === 410 || remote?.status === "cancelled") continue;
			if (!remote && response.status !== 404) throw new Error("Google HTTP " + response.status);
			const properties = remote?.extendedProperties?.private;
			if (remote && properties?.tasknotesRoster !== owner) {
				throw new Error("같은 ID를 사용하는 다른 일정이 있습니다.");
			}
			if ((!remote && !event) || (remote && event && properties?.revision === signature)) break;
			if (!current()) return;
			if (remote && !remote.etag) throw new Error("Google 일정 버전을 확인할 수 없습니다.");
			const payload = event && {
				...event,
				...(!remote ? { id } : {}),
				extendedProperties: { private: { ...properties, tasknotesRoster: owner, revision: signature } },
			};
			const result = await request({
				url: remote ? url : endpoint,
				method: !event ? "DELETE" : remote ? "PATCH" : "POST",
				headers: remote?.etag ? { "If-Match": remote.etag } : {},
				...(payload ? { contentType: "application/json", body: JSON.stringify(payload) } : {}),
			});
			// Conflicts are retried from a fresh GET by the pending-note queue.
			if (result.status < 200 || result.status >= 300) throw new Error("Google HTTP " + result.status);
			break;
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
					await reconcileShiftRoster(plan, matches[0].id, send, current);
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
	plugin.register(() => { stopped = true; window.clearTimeout(timer); });
}
