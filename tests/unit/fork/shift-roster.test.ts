import { planShiftRoster } from "../../../src/fork/calendar/shiftRoster";
import { fetchHolidayDates, reconcileShiftRoster } from "../../../src/fork/calendar/shiftRosterSync";
import type { RequestUrlParam } from "obsidian";
import { webcrypto } from "node:crypto";
import { TextEncoder } from "node:util";

const roster = { id: "sample", calendar: "Schedule", start: "2026-12-12", until: "2027-12-31",
	pattern: "야야비비주주", holidays: ["2027-02-07", "2027-09-15"] };

beforeAll(() => {
	Object.defineProperty(globalThis, "crypto", { configurable: true, value: webcrypto });
	Object.defineProperty(globalThis, "TextEncoder", { configurable: true, value: TextEncoder });
});

type Planned = NonNullable<ReturnType<typeof planShiftRoster>["series"][number]["event"]>;
function dates(event: Planned) {
	return [event.start.dateTime.slice(0, 10), ...event.recurrence.slice(1).flatMap(line =>
		line.split(":")[1].split(",").map(date => date.slice(0, 8).replace(/(....)(..)(..)/, "$1-$2-$3"))
	)];
}
function events(spec: typeof roster, shift: string) {
	return planShiftRoster(spec).series.filter(s => s.shift === shift && s.event).map(s => s.event!);
}

it("assigns all 385 Seoul dates including both pauses and the final day", () => {
	const dayEvents = events(roster, "주"), nightEvents = events(roster, "야");
	const d = new Set(dayEvents.flatMap(dates)), n = new Set(nightEvents.flatMap(dates));
	expect([d.size, n.size]).toEqual([127, 128]);
	expect([dayEvents.length, nightEvents.length]).toEqual([2, 2]);
	expect(nightEvents[0].end.dateTime).toBe("2026-12-13T07:00:00+09:00");
	expect(dayEvents[0].start.dateTime).toBe("2026-12-16T07:00:00+09:00");
	expect(nightEvents[0].start.dateTime).toBe("2026-12-12T19:00:00+09:00");
	expect(nightEvents[0].reminders.overrides).toEqual([{ method: "popup", minutes: 30 }]);
	for (let i = 0; i < 385; i++) {
		const date = new Date(Date.UTC(2026, 11, 12 + i)).toISOString().slice(0, 10);
		const expected = roster.holidays.includes(date) ? "비" :
			roster.pattern[(i - roster.holidays.filter(h => h < date).length) % 6];
		expect([d.has(date), n.has(date)]).toEqual([expected === "주", expected === "야"]);
	}
	expect(() => planShiftRoster({ ...roster, holidays: ["2027-02-30"] })).toThrow();
});

it("cuts a long roster into events Google accepts and plans unused parts for deletion", () => {
	const long = { ...roster, until: "2031-12-31", holidays: [] };
	const plan = planShiftRoster(long).series;
	const used = plan.filter(s => s.event);
	// 150 dates passed and 250 failed against Google, so no event may list more than 120.
	for (const { event } of used) expect(dates(event!).length).toBeLessThanOrEqual(120);
	expect(plan.filter(s => !s.event).length).toBeGreaterThan(0);
	expect(() => planShiftRoster({ ...long, until: "2099-12-31" })).toThrow("너무 깁니다");
});

it("retries a partial insert, updates holiday changes and can reintroduce a removed shift", async () => {
	const remote = new Map<string, Record<string, unknown>>();
	let inserts = 0;
	let writes: string[] = [];
	const request = async (args: RequestUrlParam) => {
		const id = args.url.split("/").pop()!;
		if (args.method === "GET") return { status: remote.has(id) ? 200 : 404, json: remote.get(id) };
		const body = args.body ? JSON.parse(String(args.body)) : {};
		if (args.method === "POST" && ++inserts === 2) return { status: 503, json: {} };
		writes.push(args.method!);
		remote.set(body.id || id, args.method === "DELETE" ? { status: "cancelled" } : { ...body, etag: "test" });
		return { status: 200, json: {} };
	};
	const sync = (spec: typeof roster) => reconcileShiftRoster(planShiftRoster(spec), "cal", request, () => true);
	const count = (kind: string) => writes.filter(w => w === kind).length;
	// 주 and 야 each need two events (120 + the rest); the second insert fails once.
	await expect(sync(roster)).rejects.toThrow("503");
	await sync(roster);
	expect(count("POST")).toBe(4);
	writes = [];
	await sync(roster);
	expect(writes).toEqual([]);
	await sync({ ...roster, holidays: [] });
	expect(writes.length).toBeGreaterThan(0);
	expect(writes.every(w => w === "PATCH")).toBe(true);
	writes = [];
	await sync({ ...roster, pattern: "주" });
	expect(count("DELETE")).toBe(2);
	writes = [];
	await sync(roster);
	expect(count("POST")).toBe(2);
	expect(count("DELETE")).toBe(2);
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
	expect(planShiftRoster({ ...covered, holidays: await fetchHolidayDates(covered, request) }).series.filter(s => s.event)).toHaveLength(4);
	expect(await fetchHolidayDates({ ...raw, holidayCalendar: undefined }, request)).toEqual([]);
});
