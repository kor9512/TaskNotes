import { splitMonthEndRecurrence } from "../../../src/fork/calendar/monthEndRecurrence";

// Jest maps `rrule` to a small mock, so dates are not expanded here. The emitted
// rules were checked against Google Calendar itself (2027-01..2028-03: 30th each
// month, 2027-02-28, 2028-02-29, no duplicates) and are plain RFC 5545 without BYSETPOS.
it("turns 'day 30 or month end' into two BYSETPOS-free rules", () => {
	expect(splitMonthEndRecurrence(["RRULE:FREQ=MONTHLY;BYMONTHDAY=28,29,30;BYSETPOS=-1"])).toEqual([
		"RRULE:FREQ=MONTHLY;BYMONTHDAY=30",
		"RRULE:FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=-1",
	]);
});

it("turns 28..31 into the last day and keeps UNTIL on every emitted rule", () => {
	expect(splitMonthEndRecurrence([
		"RRULE:FREQ=MONTHLY;BYMONTHDAY=28,29,30,31;BYSETPOS=-1;UNTIL=20271231T000000Z",
	])).toEqual(["RRULE:FREQ=MONTHLY;BYMONTHDAY=-1;UNTIL=20271231T000000Z"]);
	expect(splitMonthEndRecurrence([
		"RRULE:FREQ=MONTHLY;BYMONTHDAY=28,29,30;BYSETPOS=-1;UNTIL=20271231T000000Z",
	])).toEqual([
		"RRULE:FREQ=MONTHLY;BYMONTHDAY=30;UNTIL=20271231T000000Z",
		"RRULE:FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=-1;UNTIL=20271231T000000Z",
	]);
});

it("leaves rules it cannot rewrite exactly, and non-RRULE lines, alone", () => {
	const keep = [
		"RRULE:FREQ=MONTHLY;BYMONTHDAY=-1",
		"RRULE:FREQ=MONTHLY;BYMONTHDAY=28,29,30;BYSETPOS=-1;COUNT=5",
		"RRULE:FREQ=MONTHLY;INTERVAL=2;BYMONTHDAY=28,29,30;BYSETPOS=-1",
		"RRULE:FREQ=MONTHLY;BYMONTHDAY=29,30,31;BYSETPOS=-1",
		"EXDATE;VALUE=DATE:20270228",
	];
	expect(splitMonthEndRecurrence(keep)).toEqual(keep);
});
