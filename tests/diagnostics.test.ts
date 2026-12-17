import { describe, expect, it } from "vitest";
import {
	ACTIVE_ENERGY,
	diagnoseBurn,
	findKcal,
	formatDiagnosis,
	type BurnProbe,
} from "../src/jobs/diagnostics";
import { TOTAL_CALORIES } from "../src/jobs/burn";
import { AuthError } from "../src/google/http";
import { FakeGoogle, ok } from "./helpers";

const DATE = "2026-12-16";
const civil = { year: 2026, month: 12, day: 16 };

function bodyOf(google: FakeGoogle, index: number): Record<string, unknown> {
	return JSON.parse(google.apiRequests()[index]?.body ?? "{}") as Record<string, unknown>;
}

describe("diagnoseBurn", () => {
	it("reports the default total for the day, sending no source family", async () => {
		const google = new FakeGoogle();
		google.burn.set(DATE, 3101.4);
		const probe: BurnProbe = { label: "default", dataType: TOTAL_CALORIES, daysBefore: 0 };

		const [result] = await diagnoseBurn(DATE, google.client(), [probe]);

		expect(result?.kcal).toBe(3101);
		const body = bodyOf(google, 0);
		expect(body.dataSourceFamily).toBeUndefined();
		expect(body.range).toEqual({
			start: { date: civil },
			end: { date: { year: 2026, month: 12, day: 17 } },
		});
	});

	it("sends the source family and a longer range, and picks out the requested day", async () => {
		const google = new FakeGoogle();
		google.burn.set("2026-12-14", 3624);
		google.burn.set(DATE, 3485);
		const probe: BurnProbe = {
			label: "wearables",
			dataType: TOTAL_CALORIES,
			family: "google-wearables",
			daysBefore: 2,
		};

		const [result] = await diagnoseBurn(DATE, google.client(), [probe]);

		expect(result?.kcal).toBe(3485);
		const body = bodyOf(google, 0);
		expect(body.dataSourceFamily).toBe("users/me/dataSourceFamilies/google-wearables");
		expect((body.range as { start: { date: unknown } }).start.date).toEqual({
			year: 2026,
			month: 12,
			day: 14,
		});
	});

	it("reads active energy whatever its value field is called", async () => {
		const google = new FakeGoogle();
		google.overrides.push((request) =>
			request.url.includes(`${ACTIVE_ENERGY}/dataPoints:dailyRollUp`)
				? ok({
						rollupDataPoints: [
							{
								civilStartTime: { date: civil },
								activeEnergyBurned: { kcalSum: 812.6 },
							},
						],
					})
				: undefined,
		);
		const probe: BurnProbe = { label: "active", dataType: ACTIVE_ENERGY, daysBefore: 0 };

		const [result] = await diagnoseBurn(DATE, google.client(), [probe]);

		expect(result?.kcal).toBe(813);
	});

	it("reports a failed request and carries on with the rest", async () => {
		const google = new FakeGoogle();
		google.burn.set(DATE, 3101);
		google.overrides.push((request) =>
			request.body?.includes("google-sources")
				? { status: 400, json: { error: { message: "bad family" } } }
				: undefined,
		);
		const probes: BurnProbe[] = [
			{ label: "bad", dataType: TOTAL_CALORIES, family: "google-sources", daysBefore: 0 },
			{ label: "good", dataType: TOTAL_CALORIES, daysBefore: 0 },
		];

		const results = await diagnoseBurn(DATE, google.client(), probes);

		expect(results[0]?.error).toContain("bad family");
		expect(results[1]?.kcal).toBe(3101);
	});

	it("stops on an auth failure", async () => {
		const google = new FakeGoogle();
		google.overrides.push((request) =>
			request.url.includes("dailyRollUp")
				? { status: 401, json: { error: { message: "expired" } } }
				: undefined,
		);
		const probe: BurnProbe = { label: "default", dataType: TOTAL_CALORIES, daysBefore: 0 };

		await expect(diagnoseBurn(DATE, google.client(), [probe])).rejects.toBeInstanceOf(
			AuthError,
		);
	});
});

describe("formatDiagnosis", () => {
	it("lists a summary line per probe before the raw responses", () => {
		const probe = (label: string): BurnProbe => ({
			label,
			dataType: TOTAL_CALORIES,
			daysBefore: 0,
		});
		const text = formatDiagnosis(DATE, [
			{ probe: probe("A"), kcal: 3101, raw: { x: 1 } },
			{ probe: probe("B"), raw: [] },
			{ probe: probe("C"), error: "denied" },
		]);

		expect(text).toContain("A: 3101 kcal\nB: no data\nC: error: denied");
		expect(text.indexOf("Raw responses")).toBeGreaterThan(text.indexOf("C: error"));
		expect(text).not.toContain("C:\n");
	});
});

describe("findKcal", () => {
	it("ignores civil dates and finds a nested kcal value", () => {
		expect(
			findKcal({ civilStartTime: { date: civil }, totalCalories: { kcalSum: 2286.2 } }),
		).toBe(2286);
		expect(findKcal({ civilStartTime: { date: civil } })).toBeUndefined();
	});
});
