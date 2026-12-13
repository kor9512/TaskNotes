import { forkFeature } from "../featureFlags";

// "Day 30, or the last day in months that have no 30th" is written in RFC 5545 as
// FREQ=MONTHLY;BYMONTHDAY=28,29,30;BYSETPOS=-1. Google expands that correctly, but
// some clients (Samsung Calendar) ignore BYSETPOS and show 28, 29 and 30 together.
// Equivalent rules without BYSETPOS work everywhere, so they are sent instead:
//   28..30[,31] -> day 30 (months without one are skipped) + February's last day
//   28..31      -> BYMONTHDAY=-1 (the last day)
// Rules this cannot rewrite exactly (COUNT, INTERVAL > 1, other day lists) are kept as is.
export function splitMonthEndRecurrence(lines: string[]): string[] {
	return lines.flatMap(line => {
		const match = /^RRULE:(.*)$/.exec(line);
		if (!match) return [line];
		const parts = new Map(match[1].split(";").map(part => {
			const [key, ...rest] = part.split("=");
			return [key, rest.join("=")] as const;
		}));
		const days = (parts.get("BYMONTHDAY") ?? "").split(",").filter(Boolean).map(Number).sort((a, b) => a - b);
		const interval = Number(parts.get("INTERVAL") ?? "1");
		const supported = parts.get("FREQ") === "MONTHLY" && parts.get("BYSETPOS") === "-1" &&
			!parts.has("COUNT") && interval === 1 && !parts.has("BYDAY") && !parts.has("BYMONTH") &&
			days.length >= 3 && days.every(day => Number.isInteger(day) && day >= 28 && day <= 31) &&
			[28, 29, 30].every(day => days.includes(day)) && new Set(days).size === days.length;
		if (!supported) return [line];
		const until = parts.has("UNTIL") ? ";UNTIL=" + parts.get("UNTIL") : "";
		if (days.includes(31)) return ["RRULE:FREQ=MONTHLY;BYMONTHDAY=-1" + until];
		return [
			"RRULE:FREQ=MONTHLY;BYMONTHDAY=30" + until,
			"RRULE:FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=-1" + until,
		];
	});
}

export function forkRecurrenceLines(
	plugin: Parameters<typeof forkFeature>[0], lines: string[]
): string[] {
	return forkFeature(plugin, "monthEndSplit") ? splitMonthEndRecurrence(lines) : lines;
}
