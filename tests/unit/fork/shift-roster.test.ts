import { planShiftRoster } from "../../../src/fork/calendar/shiftRoster";
import { fetchHolidayDates, reconcileShiftRoster } from "../../../src/fork/calendar/shiftRosterSync";
import { getStableGoogleEventId } from "../../../src/fork/calendar/eventShape";
import type { RequestUrlParam } from "obsidian";
import { webcrypto } from "node:crypto";
import { TextEncoder } from "node:util";

const roster = { id: "sample", calendar: "Schedule", start: "2026-12-12", until: "2027-12-31",
	pattern: "야야비비주주", holidays: ["2027-02-07", "2027-09-15"] };

beforeAll(() => {
	Object.defineProperty(globalThis, "crypto", { configurable: true, value: webcrypto });
	Object.defineProperty(globalThis, "TextEncoder", { configurable: true, value: TextEncoder });
});

const TODAY = "2026-12-14";
const plan = (spec: Record<string, unknown>, today = TODAY) => planShiftRoster(spec, today);
const byDate = (spec: Record<string, unknown>, today = TODAY) =>
	new Map(plan(spec, today).days.flatMap(d => d.dates.map(date => [date, d.shift] as const)));

it("assigns shifts by the pattern, pausing the cycle on holidays", () => {
	const all = byDate({ ...roster, until: "2027-12-31" });
	for (let i = 0; i < 385; i++) {
		const date = new Date(Date.UTC(2026, 11, 12 + i)).toISOString().slice(0, 10);
		const expected = roster.holidays.includes(date) ? "비" :
			roster.pattern[(i - roster.holidays.filter(h => h < date).length) % 6];
		expect(all.get(date) ?? "비").toBe(expected === "비" ? "비" : expected);
	}
	expect(() => plan({ ...roster, holidays: ["2027-02-30"] })).toThrow();
});

it("builds one event per shift and month with the rest of the month on one RDATE line", () => {
	const days = plan(roster).days;
	expect(days.map(d => d.key).slice(0, 2).sort()).toEqual(["야2026-12", "주2026-12"]);
	const dec = days.find(d => d.key === "주2026-12")!;
	expect(dec.event).toMatchObject({
		summary: "주간",
		start: { dateTime: "2026-12-16T07:00:00+09:00" }, end: { dateTime: "2026-12-16T19:00:00+09:00" },
		reminders: { overrides: [{ method: "popup", minutes: 30 }] },
	});
	expect(dec.event.recurrence).toEqual(["RRULE:FREQ=DAILY;COUNT=1", expect.stringMatching(/^RDATE;TZID=Asia\/Seoul:20261217T070000,/)]);
	const night = days.find(d => d.key === "야2026-12")!;
	expect(night.event).toMatchObject({ start: { dateTime: "2026-12-12T19:00:00+09:00" }, end: { dateTime: "2026-12-13T07:00:00+09:00" } });
	// Samsung showed one RDATE line of 32 dates, but not 64 over two lines.
	for (const d of days) {
		const rec = (d.event.recurrence as string[] | undefined) ?? [];
		expect(rec.filter(l => l.startsWith("RDATE"))).toHaveLength(rec.length ? 1 : 0);
		expect(d.dates.length).toBeLessThanOrEqual(31);
	}
});

it("skips months before the current one and stops at until", () => {
	const keys = plan(roster, "2027-03-20").days.map(d => d.key);
	expect(keys[0]).toMatch(/2027-03$/);
	expect(keys.every(k => k.slice(1) >= "2027-03")).toBe(true);
	expect(plan({ ...roster, until: "2026-12-20" }).days.flatMap(d => d.dates).every(d => d <= "2026-12-20")).toBe(true);
	expect(plan({ ...roster, until: "2031-12-31", holidays: [] }).days.length).toBe(122); // 61 months x 2 shifts
});

type Item = Record<string, any>;
function fakeGoogle() {
	const store = new Map<string, Item>();
	const log: string[] = [];
	const request = async (args: RequestUrlParam) => {
		const url = new URL(args.url);
		const id = url.pathname.split("/").pop()!;
		const method = args.method ?? "GET";
		const body = args.body ? JSON.parse(String(args.body)) : {};
		if (method === "GET" && id === "events") {
			const set = url.searchParams.get("privateExtendedProperty")!.split("=")[1];
			const items = [...store.values()].filter(e => e.status !== "cancelled" && e.extendedProperties?.private?.tasknotesRosterSet === set);
			return { status: 200, json: { items } };
		}
		if (method === "GET") return { status: store.has(id) ? 200 : 404, json: store.get(id) };
		log.push(method);
		if (method === "POST") {
			if (store.has(body.id)) return { status: 409, json: {} };
			store.set(body.id, { ...body, etag: "e" });
		} else if (method === "PATCH") store.set(id, { ...store.get(id), ...body });
		else store.set(id, { ...store.get(id), status: "cancelled" });
		return { status: 200, json: {} };
	};
	return { store, log, request };
}

it("inserts missing months, patches changes, deletes removed future months and keeps the past", async () => {
	const g = fakeGoogle();
	const sync = (spec: Record<string, unknown>, today = TODAY) =>
		reconcileShiftRoster(plan(spec, today), "cal", g.request, () => true);
	const live = () => [...g.store.values()].filter(e => e.status !== "cancelled");
	await sync(roster);
	const total = plan(roster).days.length;
	expect(live()).toHaveLength(total);
	expect(g.log.every(m => m === "POST")).toBe(true);
	g.log.length = 0;
	await sync(roster);
	expect(g.log).toEqual([]);
	// a holiday removed shifts every later day: only changed days are patched
	await sync({ ...roster, holidays: ["2027-09-15"] });
	expect(g.log.length).toBeGreaterThan(0);
	expect(g.log.every(m => m === "PATCH" || m === "POST" || m === "DELETE")).toBe(true);
	expect(live().map(e => e.extendedProperties.private.rosterKey).sort())
		.toEqual(plan({ ...roster, holidays: ["2027-09-15"] }).days.map(d => d.key).sort());
	// rolling into the next month leaves the earlier month's events alone
	g.log.length = 0;
	await sync({ ...roster, holidays: ["2027-09-15"] }, "2027-01-05");
	expect(g.log.filter(m => m === "DELETE")).toHaveLength(0);
	expect(live().some(e => e.extendedProperties.private.rosterKey === "야2026-12")).toBe(true);
});

it("reuses a removed month with the next free id and removes the old recurring series", async () => {
	const g = fakeGoogle();
	const sync = (spec: Record<string, unknown>) =>
		reconcileShiftRoster(plan(spec), "cal", g.request, () => true);
	await sync(roster);
	await sync({ ...roster, pattern: "주" });
	g.log.length = 0;
	await sync(roster);
	expect(g.log.filter(m => m === "POST").length).toBeGreaterThan(0);
	const keys = [...g.store.values()].filter(e => e.status !== "cancelled").map(e => e.extendedProperties.private.rosterKey).sort();
	expect(keys).toEqual(plan(roster).days.map(d => d.key).sort());
	expect(new Set(g.store.keys()).size).toBeGreaterThan(keys.length);
});

it("deletes the earlier recurring series left by the previous design", async () => {
	const g = fakeGoogle();
	const owner = await getStableGoogleEventId("shiftRoster/sample/주", "cal");
	g.store.set(owner, { id: owner, etag: "e", extendedProperties: { private: { tasknotesRoster: owner } } });
	await reconcileShiftRoster(plan(roster), "cal", g.request, () => true);
	expect(g.store.get(owner)!.status).toBe("cancelled");
});

it("takes pause days from the holiday calendar by exact title and rejects uncovered years", async () => {
	const items = [
		{ summary: "설날", start: { date: "2027-02-07" } }, { summary: "설날 연휴", start: { date: "2027-02-06" } },
		{ summary: "추석", start: { date: "2027-09-15" } }, { summary: "삼일절", start: { date: "2027-03-01" } },
		{ summary: "설날", start: { date: "2028-01-26" } }, { summary: "기독탄신일", start: { date: "2026-12-25" } },
	];
	const request = async () => ({ status: 200, json: { items } });
	const raw = { ...roster, holidays: undefined, holidayCalendar: "ko", until: "2029-12-31" };
	await expect(fetchHolidayDates(raw, request)).rejects.toThrow("2029");
	const covered = { ...raw, until: "2027-12-31" };
	expect(await fetchHolidayDates(covered, request)).toEqual(["2027-02-07", "2027-09-15"]);
		expect(await fetchHolidayDates({ ...raw, holidayCalendar: undefined }, request)).toEqual([]);
});
