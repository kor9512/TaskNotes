// Civil dates are counted independently of the device time zone. Only the Google
// payload has times, all expressed in the roster's Korean time zone.
const DAY = 86_400_000;
const SEOUL = "Asia/Seoul";
const PART_DATES = 120;
const MAX_PARTS = 16;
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

export function planShiftRoster(raw: unknown) {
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
	const paused = new Set((holidays ?? []).map(dayNumber));
	const dates: Record<keyof typeof shifts, number[]> = { 주: [], 야: [] };
	let position = 0;
	for (let day = first; day <= last; day++) {
		if (paused.has(day)) continue;
		const shift = pattern[position++ % pattern.length];
		if (shift === "주" || shift === "야") dates[shift].push(day);
	}
	// Google rejects one event that lists too many dates ("exceeds the allowed size
	// limit": 150 dates passed, 250 failed), so each shift is cut into events of
	// at most PART_DATES dates. Unused trailing parts are planned as null so that
	// events left over from a longer roster are deleted.
	const series = (["주", "야"] as const).flatMap((shift) => {
		const parts = Math.ceil(dates[shift].length / PART_DATES);
		if (parts > MAX_PARTS) throw new Error("교대표 기간이 너무 깁니다. 종료일을 앞당기세요.");
		return Array.from({ length: MAX_PARTS }, (_, part) => {
			const [day, ...additional] = dates[shift].slice(part * PART_DATES, (part + 1) * PART_DATES);
			if (day === undefined) return { shift, part, event: null };
			const { title, hour } = shifts[shift];
			const endDay = shift === "야" ? day + 1 : day;
			const endHour = shift === "야" ? "07" : "19";
			const recurrence = ["RRULE:FREQ=DAILY;COUNT=1"];
			for (let i = 0; i < additional.length; i += 32) {
				const times = additional.slice(i, i + 32).map((date) =>
					isoDay(date).replace(/-/g, "") + "T" + hour + "0000"
				);
				recurrence.push("RDATE;TZID=Asia/Seoul:" + times.join(","));
			}
			const event = {
				summary: title,
				start: { dateTime: isoDay(day) + "T" + hour + ":00:00+09:00", timeZone: SEOUL },
				end: { dateTime: isoDay(endDay) + "T" + endHour + ":00:00+09:00", timeZone: SEOUL },
				reminders: { useDefault: false, overrides: [{ method: "popup", minutes: 30 }] },
				recurrence,
			};
			return { shift, part, event };
		});
	});
	return { id: id.trim(), calendar: calendar.trim(), series };
}
