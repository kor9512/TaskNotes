// Civil dates are counted independently of the device time zone. Only the Google
// payload has times, all expressed in the roster's Korean time zone.
const DAY = 86_400_000;
const SEOUL = "Asia/Seoul";
const DEFAULT_WINDOW_DAYS = 400;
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

// One Google event per working day. Samsung Calendar shows nothing for an event
// that lists dates in RDATE (2026-12-14 on a phone), and ignores BYSETPOS, so a
// plain single event is the only form every client reads. Only days from
// yesterday to `windowDays` ahead are planned (default 400), because years of
// separate events would be thousands of API calls; the plugin re-plans daily.
export function planShiftRoster(raw: unknown, today: string = seoulToday()) {
	if (!raw || typeof raw !== "object") throw new Error("shiftRoster 형식을 확인하세요.");
	const { id, calendar, start, until, pattern, holidays, windowDays } = raw as Record<string, unknown>;
	if (typeof id !== "string" || !id.trim() || typeof calendar !== "string" || !calendar.trim()) {
		throw new Error("교대표 id와 대상 calendar를 입력하세요.");
	}
	if (typeof pattern !== "string" || !/^[주야비]+$/u.test(pattern) ||
		(holidays !== undefined && !Array.isArray(holidays))) {
		throw new Error("pattern에는 주·야·비를 쓰고 holidays에는 날짜 목록을 입력하세요.");
	}
	if (windowDays !== undefined && !(Number.isInteger(windowDays) && (windowDays as number) >= 1)) {
		throw new Error("windowDays는 1 이상의 정수여야 합니다.");
	}
	const first = dayNumber(start);
	const last = dayNumber(until);
	if (first > last) throw new Error("종료일이 시작일보다 빠릅니다.");
	const from = dayNumber(today) - 1;
	const to = from + 1 + ((windowDays as number | undefined) ?? DEFAULT_WINDOW_DAYS);
	const paused = new Set((holidays ?? []).map(dayNumber));
	const days: { key: string; shift: string; date: string; event: Record<string, unknown> }[] = [];
	let position = 0;
	for (let day = first; day <= last && day <= to; day++) {
		if (paused.has(day)) continue;
		const shift = pattern[position++ % pattern.length];
		if ((shift !== "주" && shift !== "야") || day < from) continue;
		const { title, hour } = shifts[shift];
		const endDay = shift === "야" ? day + 1 : day;
		days.push({
			key: shift + isoDay(day), shift, date: isoDay(day),
			event: {
				summary: title,
				start: { dateTime: isoDay(day) + "T" + hour + ":00:00+09:00", timeZone: SEOUL },
				end: { dateTime: isoDay(endDay) + "T" + (shift === "야" ? "07" : "19") + ":00:00+09:00", timeZone: SEOUL },
				reminders: { useDefault: false, overrides: [{ method: "popup", minutes: 30 }] },
			},
		});
	}
	return { id: id.trim(), calendar: calendar.trim(), from: isoDay(from), days };
}
