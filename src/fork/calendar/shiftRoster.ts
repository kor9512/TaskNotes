// Civil dates are counted independently of the device time zone. Only the Google
// payload has times, all expressed in the roster's Korean time zone.
const DAY = 86_400_000;
const SEOUL = "Asia/Seoul";
const shifts = { 주: { title: "주간", hour: "07" }, 야: { title: "야간", hour: "19" } } as const;

function dayNumber(value: unknown): number {
	if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
		throw new Error("날짜를 YYYY-MM-DD로 입력하세요.");
	}
	const milliseconds = Date.parse(value + "T00:00:00Z");
	if (!Number.isFinite(milliseconds) || isoDay(milliseconds / DAY) !== value) {
		throw new Error("존재하지 않는 날짜입니다.");
	}
	return milliseconds / DAY;
}

function isoDay(day: number): string {
	return new Date(day * DAY).toISOString().slice(0, 10);
}

function seoulToday(): string {
	return new Date(Date.now() + 9 * 3_600_000).toISOString().slice(0, 10);
}

// One Google event per shift per calendar month; the month's working days after
// the first go in a single RDATE line. Measured on Samsung Calendar (2026-12-14):
// one RDATE line of up to 32 dates shows, but 64 dates over two lines, and 120
// dates over four lines, did not show at all, and so did not an RRULE pair for
// "day 30". A month has at most 31 dates, so a month always fits one line.
// Months before the current one are left alone (never created or changed).
export function planShiftRoster(raw: unknown, today: string = seoulToday()) {
	if (!raw || typeof raw !== "object") throw new Error("shiftRoster 형식을 확인하세요.");
	const { id, calendar, start, until, pattern, holidays } = raw as Record<string, unknown>;
	if (typeof id !== "string" || !id.trim() || typeof calendar !== "string" || !calendar.trim()) {
		throw new Error("교대표 id와 대상 calendar를 입력하세요.");
	}
	if (typeof pattern !== "string" || !/^[주야비]+$/u.test(pattern) ||
		(holidays !== undefined && !Array.isArray(holidays))) {
		throw new Error("pattern에는 주·야·비를 쓰고 holidays에는 날짜 목록을 입력하세요.");
	}
	const first = dayNumber(start);
	const last = dayNumber(until);
	if (first > last) throw new Error("종료일이 시작일보다 빠릅니다.");
	dayNumber(today);
	const from = today.slice(0, 7);
	const paused = new Set((holidays ?? []).map(dayNumber));
	const months = new Map<string, number[]>();
	let position = 0;
	for (let day = first; day <= last; day++) {
		if (paused.has(day)) continue;
		const shift = pattern[position++ % pattern.length];
		if (shift !== "주" && shift !== "야") continue;
		const key = shift + isoDay(day).slice(0, 7);
		if (key.slice(1) < from) continue;
		months.set(key, [...(months.get(key) ?? []), day]);
	}
	const days = [...months].map(([key, list]) => {
		const shift = key[0] as keyof typeof shifts;
		const { title, hour } = shifts[shift];
		const [day, ...additional] = list;
		const endDay = shift === "야" ? day + 1 : day;
		const event: Record<string, unknown> = {
			summary: title,
			start: { dateTime: isoDay(day) + "T" + hour + ":00:00+09:00", timeZone: SEOUL },
			end: { dateTime: isoDay(endDay) + "T" + (shift === "야" ? "07" : "19") + ":00:00+09:00", timeZone: SEOUL },
			reminders: { useDefault: false, overrides: [{ method: "popup", minutes: 30 }] },
		};
		if (additional.length) {
			event.recurrence = ["RRULE:FREQ=DAILY;COUNT=1", "RDATE;TZID=Asia/Seoul:" +
				additional.map(date => isoDay(date).replace(/-/g, "") + "T" + hour + "0000").join(",")];
		}
		return { key, shift, date: isoDay(day), dates: list.map(isoDay), event };
	});
	return { id: id.trim(), calendar: calendar.trim(), from, days };
}
