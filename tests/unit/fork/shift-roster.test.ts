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
	new Map(plan(spec, today).days.map(d => [d.date, d.shift]));

it("assigns shifts by the pattern, pausing the cycle on holidays", () => {
	const all = byDate({ ...roster, windowDays: 1000 }, "2026-12-13");
	for (let i = 0; i < 385; i++) {
		const date = new Date(Date.UTC(2026, 11, 12 + i)).toISOString().slice(0, 10);
		const expected = roster.holidays.includes(date) ? "비" :
			roster.pattern[(i - roster.holidays.filter(h => h < date).length) % 6];
		// the plan starts yesterday (12-12 here) so every date from 12-12 is present
		expect(all.get(date) ?? "비").toBe(expected === "비" ? "비" : expected);
	}
	const first = plan(roster).days.find(d => d.shift === "주")!;
	expect(first.event).toMatchObject({
		summary: "주간",
		start: { dateTime: "2026-12-16T07:00:00+09:00" }, end: { dateTime: "2026-12-16T19:00:00+09:00" },
		reminders: { overrides: [{ method: "popup", minutes: 30 }] },
	});
	expect(first.event).not.toHaveProperty("recurrence");
	const night = plan(roster).days.find(d => d.key === "야2026-12-13")!;
	expect(night.event).toMatchObject({ start: { dateTime: "2026-12-13T19:00:00+09:00" }, end: { dateTime: "2026-12-14T07:00:00+09:00" } });
	expect(() => plan({ ...roster, holidays: ["2027-02-30"] })).toThrow();
});

it("plans only yesterday through windowDays ahead and stops at until", () => {
	const dates = [...byDate(roster).keys()].sort();
	expect(dates[0] >= "2026-12-13").toBe(true);
	expect(dates[dates.length - 1] <= "2028-01-22").toBe(true);
	expect(dates.length).toBeGreaterThan(250);
	const short = [...byDate({ ...roster, windowDays: 10 }).keys()];
	expect(short.every(d => d <= "2026-12-25")).toBe(true);
	expect([...byDate({ ...roster, until: "2026-12-20" }).keys()].every(d => d <= "2026-12-20")).toBe(true);
	expect(() => plan({ ...roster, windowDays: 0 })).toThrow();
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

it("inserts missing days, patches changes, deletes removed future days and keeps the past", async () => {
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
	// rolling forward a day leaves yesterday's events alone and adds the new last day
	g.log.length = 0;
	await sync({ ...roster, holidays: ["2027-09-15"] }, "2026-12-15");
	expect(g.log.filter(m => m === "DELETE")).toHaveLength(0);
	expect(live().some(e => e.extendedProperties.private.rosterKey === "야2026-12-13")).toBe(true);
});

it("reuses a removed day with the next free id and removes the old recurring series", async () => {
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
