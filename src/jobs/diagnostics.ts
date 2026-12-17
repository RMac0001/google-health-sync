import { addDays, toCivilDate } from "../dates";
import type { DailyRollupDataPoint, GoogleHealthClient } from "../google/client";
import { AuthError, errorMessage } from "../google/http";
import { TOTAL_CALORIES, rollupDate } from "./burn";

export const ACTIVE_ENERGY = "active-energy-burned";

/** One roll-up request the burn diagnostic makes. */
export interface BurnProbe {
	label: string;
	dataType: string;
	/** Data source family; undefined means Google's default (all sources), as the sync uses. */
	family?: string;
	/** Days before `date` included in the range, to mimic the sync's multi-day request. */
	daysBefore: number;
}

export const BURN_PROBES: readonly BurnProbe[] = [
	{ label: "Total, all sources (what the sync uses)", dataType: TOTAL_CALORIES, daysBefore: 0 },
	{
		label: "Total, all sources, 3-day request",
		dataType: TOTAL_CALORIES,
		daysBefore: 2,
	},
	{
		label: "Total, Google/Fitbit wearables only",
		dataType: TOTAL_CALORIES,
		family: "google-wearables",
		daysBefore: 0,
	},
	{
		label: "Total, Google sources",
		dataType: TOTAL_CALORIES,
		family: "google-sources",
		daysBefore: 0,
	},
	{ label: "Active, all sources", dataType: ACTIVE_ENERGY, daysBefore: 0 },
	{
		label: "Active, Google/Fitbit wearables only",
		dataType: ACTIVE_ENERGY,
		family: "google-wearables",
		daysBefore: 0,
	},
];

export interface ProbeResult {
	probe: BurnProbe;
	/** kcal for `date`, if the response had one. */
	kcal?: number;
	/** The response's point for `date` (or every point, if none matched). */
	raw?: unknown;
	error?: string;
}

/**
 * Asks Google for `date`'s burn several ways (source families, range length, total vs
 * active) so the results can be compared with the Google Health app. Read-only: writes
 * nothing to Google or the vault. A failed request is reported, not thrown, except an
 * auth failure, which would fail every request.
 */
export async function diagnoseBurn(
	date: string,
	client: GoogleHealthClient,
	probes: readonly BurnProbe[] = BURN_PROBES,
): Promise<ProbeResult[]> {
	const results: ProbeResult[] = [];
	for (const probe of probes) {
		try {
			const points = await client.dailyRollUp(
				probe.dataType,
				toCivilDate(addDays(date, -probe.daysBefore)),
				toCivilDate(addDays(date, 1)),
				probe.family,
			);
			const point = points.find((p) => rollupDate(p) === date);
			results.push({
				probe,
				kcal: point ? findKcal(point) : undefined,
				raw: point ?? points,
			});
		} catch (error) {
			if (error instanceof AuthError) throw error;
			results.push({ probe, error: errorMessage(error) });
		}
	}
	return results;
}

/** Plain-text report: a summary line per probe, then each raw response. */
export function formatDiagnosis(date: string, results: ProbeResult[]): string {
	const lines = [`Burn for ${date} as Google's API reports it`, ""];
	for (const { probe, kcal, error } of results) {
		const value = error ? `error: ${error}` : kcal === undefined ? "no data" : `${kcal} kcal`;
		lines.push(`${probe.label}: ${value}`);
	}
	lines.push("", "Raw responses", "");
	for (const { probe, raw, error } of results) {
		if (error) continue;
		lines.push(`${probe.label}:`, JSON.stringify(raw, null, 2), "");
	}
	return lines.join("\n").trimEnd();
}

/**
 * The calorie value in a roll-up point, whatever the data type calls it: the first finite
 * number under a key containing "kcal" (e.g. `totalCalories.kcalSum`). Rounded to whole kcal.
 */
export function findKcal(point: DailyRollupDataPoint): number | undefined {
	const search = (value: unknown): number | undefined => {
		if (!value || typeof value !== "object") return undefined;
		for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
			if (key.startsWith("civil")) continue;
			if (/kcal/i.test(key) && typeof child === "number" && Number.isFinite(child)) {
				return Math.round(child);
			}
			const nested = search(child);
			if (nested !== undefined) return nested;
		}
		return undefined;
	};
	return search(point);
}
