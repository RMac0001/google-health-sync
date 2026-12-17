import { Notice, Plugin, normalizePath, requestUrl, type TFile } from "obsidian";
import { Credentials, type FallbackSecrets } from "./credentials";
import {
	addDays,
	clampLookBack,
	computeSyncWindow,
	formatLocalDate,
	parseLocalDate,
} from "./dates";
import { GoogleAuth, buildAuthUrl, extractAuthCode, missingScopes } from "./google/auth";
import { GoogleHealthClient } from "./google/client";
import { errorMessage, type HttpClient } from "./google/http";
import type { FoodLogStore } from "./jobs/types";
import { TextPromptModal, TextViewModal } from "./modals";
import { diagnoseBurn, formatDiagnosis } from "./jobs/diagnostics";
import { listDayEntries } from "./jobs/intake";
import { isSyncDue } from "./scheduler";
import {
	DEFAULT_SETTINGS,
	DEFAULT_STATE,
	GoogleHealthSyncSettingTab,
	type GoogleHealthSyncSettings,
	type SyncState,
} from "./settings";
import { LOG_PREFIX, firstError, hasErrors, runSync, summarize, type RunReport } from "./sync";

interface PluginData {
	settings?: Partial<GoogleHealthSyncSettings>;
	state?: Partial<SyncState>;
	secrets?: FallbackSecrets;
}

const CHECK_INTERVAL_MS = 60_000;
/** Notice duration that keeps it on screen until clicked. */
const STICKY = 0;
const DAILY_SYNC_KEY = "google-health-sync-daily-sync";

export default class GoogleHealthSyncPlugin extends Plugin {
	settings: GoogleHealthSyncSettings = { ...DEFAULT_SETTINGS };
	state: SyncState = { ...DEFAULT_STATE };
	credentials!: Credentials;

	private secrets: FallbackSecrets = {};
	private auth!: GoogleAuth;
	private client!: GoogleHealthClient;
	private settingTab!: GoogleHealthSyncSettingTab;
	private running = false;
	private errorNotice: Notice | null = null;
	private lastErrorMessage: string | null = null;

	async onload(): Promise<void> {
		await this.loadPluginData();

		const http = obsidianHttp;
		this.credentials = new Credentials(
			this.app,
			() => this.settings,
			this.secrets,
			() => {
				void this.savePluginData();
			},
		);
		this.auth = new GoogleAuth(http, this.credentials);
		this.client = new GoogleHealthClient(http, this.auth);

		this.settingTab = new GoogleHealthSyncSettingTab(this.app, this);
		this.addSettingTab(this.settingTab);

		this.addCommand({
			id: "sync-now",
			name: "Sync now",
			callback: () => void this.syncWindow(true),
		});
		this.addCommand({
			id: "sync-date",
			name: "Sync a specific date",
			callback: () => this.promptSyncDate(),
		});
		this.addCommand({
			id: "show-entries",
			name: "Show Google Health entries for a date",
			callback: () => this.promptShowEntries(),
		});
		this.addCommand({
			id: "show-burn",
			name: "Show Google Health burn for a date",
			callback: () => this.promptShowBurn(),
		});

		this.app.workspace.onLayoutReady(() => {
			// Catch-up: runs immediately if the sync time passed while Obsidian was closed.
			void this.checkSchedule();
			this.registerInterval(
				window.setInterval(() => void this.checkSchedule(), CHECK_INTERVAL_MS),
			);
		});
	}

	/** Whether the scheduled daily sync runs on this device (local storage, not vault-synced). */
	isDailySyncOnThisDevice(): boolean {
		return this.app.loadLocalStorage(DAILY_SYNC_KEY) === true;
	}

	setDailySyncOnThisDevice(on: boolean): void {
		this.app.saveLocalStorage(DAILY_SYNC_KEY, on ? true : null);
	}

	/** Has a refresh token and hasn't hit an auth failure since connecting. */
	isConnected(): boolean {
		return this.credentials.refreshToken() !== "" && !this.state.reconnectNeeded;
	}

	async saveSettings(): Promise<void> {
		await this.savePluginData();
	}

	/** Opens Google's consent page, then asks for the code from the redirect URL. */
	startConnect(): void {
		if (!this.settings.clientId || !this.credentials.clientSecret()) {
			new Notice("Google Health Sync: enter the client ID and client secret first.");
			return;
		}
		window.open(buildAuthUrl(this.settings.clientId, this.settings.redirectUri));
		new TextPromptModal(this.app, {
			title: "Connect Google Health",
			description:
				"Sign in and allow access in the browser. The page you land on shows a sign-in code: copy it, come back and paste it here. (If you land on another page, paste its full address instead.)",
			placeholder: "Sign-in code or address",
			submitText: "Connect",
			validate: (value) =>
				extractAuthCode(value) ? undefined : "No code found in what you pasted.",
			onSubmit: (value) => this.completeConnect(extractAuthCode(value) ?? ""),
		}).open();
	}

	async disconnect(): Promise<void> {
		this.credentials.setRefreshToken("");
		this.auth.clear();
		this.state.grantedScopes = [];
		this.state.reconnectNeeded = false;
		await this.savePluginData();
		this.settingTab.refresh();
		new Notice("Google Health Sync: disconnected.");
	}

	private async completeConnect(code: string): Promise<void> {
		try {
			const granted = await this.auth.exchangeCode(code);
			this.state.grantedScopes = granted;
			this.state.reconnectNeeded = false;
			await this.savePluginData();
			const missing = missingScopes(granted);
			new Notice(
				missing.length === 0
					? "Google Health Sync: connected."
					: `Google Health Sync: connected, but ${missing.length} permission(s) were not granted. See settings.`,
			);
		} catch (error) {
			new Notice(`Google Health Sync: connection failed. ${errorMessage(error)}`, STICKY);
		}
		this.settingTab.refresh();
	}

	private async checkSchedule(): Promise<void> {
		const due = isSyncDue(new Date(), {
			enabled: this.isDailySyncOnThisDevice(),
			connected: this.isConnected(),
			running: this.running,
			syncTime: this.settings.syncTime,
			lastRunDate: this.state.lastRunDate,
			lastAttemptAt: this.state.lastAttemptAt,
		});
		if (due) await this.syncWindow(false);
	}

	/** The daily run: yesterday plus the look-back / catch-up window. */
	private async syncWindow(manual: boolean): Promise<void> {
		const today = formatLocalDate(new Date());
		const dates = computeSyncWindow(
			today,
			clampLookBack(this.settings.lookBackDays),
			this.state.lastProcessedDate,
		);
		const report = await this.run(dates, manual);
		if (!report) return;

		this.state.lastAttemptAt = Date.now();
		if (!hasErrors(report)) {
			this.state.lastRunDate = today;
			this.state.lastProcessedDate = addDays(today, -1);
		}
		await this.finishRun(report, manual);
	}

	private promptSyncDate(): void {
		new TextPromptModal(this.app, {
			title: "Sync a specific date",
			description: "Pushes intake and pulls burn for one day.",
			placeholder: "YYYY-MM-DD",
			submitText: "Sync",
			validate: (value) =>
				parseLocalDate(value) ? undefined : "Enter a date as YYYY-MM-DD.",
			onSubmit: async (value) => {
				const date = formatLocalDate(parseLocalDate(value) as Date);
				const report = await this.run([date], true);
				if (report) await this.finishRun(report, true);
			},
		}).open();
	}

	/** Diagnostics: shows the raw nutrition log entries Google returns for one day. */
	private promptShowEntries(): void {
		if (!this.isConnected()) {
			new Notice("Google Health Sync: connect your Google account in settings first.");
			return;
		}
		new TextPromptModal(this.app, {
			title: "Show Google Health entries",
			description: "Lists the food entries Google Health returns for one day.",
			placeholder: "YYYY-MM-DD",
			submitText: "Show",
			validate: (value) =>
				parseLocalDate(value) ? undefined : "Enter a date as YYYY-MM-DD.",
			onSubmit: async (value) => {
				const date = formatLocalDate(parseLocalDate(value) as Date);
				try {
					const points = await listDayEntries(date, this.client);
					const text = `${points.length} entries on ${date}\n\n${JSON.stringify(points, null, 2)}`;
					new TextViewModal(this.app, `Google Health entries: ${date}`, text).open();
				} catch (error) {
					new Notice(`Google Health Sync: ${errorMessage(error)}`, STICKY);
				}
			},
		}).open();
	}

	/** Diagnostics: shows one day's burn as Google's API reports it, several ways. */
	private promptShowBurn(): void {
		if (!this.isConnected()) {
			new Notice("Google Health Sync: connect your Google account in settings first.");
			return;
		}
		new TextPromptModal(this.app, {
			title: "Show Google Health burn",
			description:
				"Asks Google for one day's calories burned several ways, to compare with the Google Health app. Changes nothing.",
			placeholder: "YYYY-MM-DD",
			submitText: "Show",
			validate: (value) =>
				parseLocalDate(value) ? undefined : "Enter a date as YYYY-MM-DD.",
			onSubmit: async (value) => {
				const date = formatLocalDate(parseLocalDate(value) as Date);
				try {
					new Notice("Google Health Sync: asking Google…");
					const results = await diagnoseBurn(date, this.client);
					const text = formatDiagnosis(date, results);
					new TextViewModal(this.app, `Google Health burn: ${date}`, text).open();
				} catch (error) {
					new Notice(`Google Health Sync: ${errorMessage(error)}`, STICKY);
				}
			},
		}).open();
	}

	/** Runs both jobs for `dates` unless a run is already in progress. */
	private async run(dates: string[], manual: boolean): Promise<RunReport | null> {
		if (this.running) {
			if (manual) new Notice("Google Health Sync: a sync is already running.");
			return null;
		}
		if (!this.isConnected()) {
			if (manual)
				new Notice("Google Health Sync: connect your Google account in settings first.");
			return null;
		}
		this.running = true;
		try {
			if (manual) new Notice("Google Health Sync: syncing…");
			return await runSync(dates, {
				store: this.foodLogStore(),
				client: this.client,
				settings: this.settings,
				grantedScopes: this.state.grantedScopes,
				log: (message) => console.debug(message),
			});
		} finally {
			this.running = false;
		}
	}

	private async finishRun(report: RunReport, manual: boolean): Promise<void> {
		this.state.lastRun = report;
		if (report.authFailed) {
			this.state.reconnectNeeded = true;
			new Notice(
				"Google Health Sync: reconnect needed. Open the plugin settings to reconnect.",
				STICKY,
			);
		} else if (hasErrors(report)) {
			const detail = firstError(report);
			this.showError(
				`Google Health Sync: ${summarize(report)}${detail ? `\n${detail}` : ""}\nDetails are under Status in the plugin settings.`,
				manual,
			);
		} else {
			this.clearError();
			if (manual) new Notice(`Google Health Sync: ${summarize(report)}`);
		}
		if (hasErrors(report)) console.warn(`${LOG_PREFIX} ${summarize(report)}`);
		await this.savePluginData();
		this.settingTab.refresh();
	}

	/**
	 * Shows an error until clicked, replacing any previous one. Scheduled retries (every 15
	 * minutes) that hit the same error stay quiet instead of stacking identical notices.
	 */
	private showError(message: string, manual: boolean): void {
		if (!manual && message === this.lastErrorMessage) return;
		this.errorNotice?.hide();
		this.errorNotice = new Notice(message, STICKY);
		this.lastErrorMessage = message;
	}

	private clearError(): void {
		this.errorNotice?.hide();
		this.errorNotice = null;
		this.lastErrorMessage = null;
	}

	private foodLogStore(): FoodLogStore {
		const { vault, metadataCache, fileManager } = this.app;
		const getFile = (path: string): TFile | null => vault.getFileByPath(normalizePath(path));
		return {
			read: (path) => {
				const file = getFile(path);
				if (!file) return null;
				return { ...(metadataCache.getFileCache(file)?.frontmatter ?? {}) };
			},
			setProperty: async (path, key, value) => {
				const file = getFile(path);
				if (!file) throw new Error(`Food log not found: ${path}`);
				await fileManager.processFrontMatter(
					file,
					(frontmatter: Record<string, unknown>) => {
						frontmatter[key] = value;
					},
				);
			},
		};
	}

	private async loadPluginData(): Promise<void> {
		const data = ((await this.loadData()) as PluginData | null) ?? {};
		// `enabled` moved to per-device local storage in 0.3.0; drop the old synced value.
		const { enabled: _legacyEnabled, ...saved } = (data.settings ?? {}) as Partial<
			GoogleHealthSyncSettings & { enabled: boolean }
		>;
		this.settings = { ...DEFAULT_SETTINGS, ...saved };
		this.state = { ...DEFAULT_STATE, ...data.state };
		Object.assign(this.secrets, data.secrets);
	}

	private async savePluginData(): Promise<void> {
		const data: PluginData = { settings: this.settings, state: this.state };
		if (this.secrets.clientSecret || this.secrets.refreshToken) data.secrets = this.secrets;
		await this.saveData(data);
	}
}

/** HttpClient backed by Obsidian's `requestUrl`, which avoids CORS restrictions. */
const obsidianHttp: HttpClient = async (request) => {
	const response = await requestUrl({
		url: request.url,
		method: request.method,
		headers: request.headers,
		contentType: request.contentType,
		body: request.body,
		throw: false,
	});
	let json: unknown;
	try {
		json = response.json as unknown;
	} catch {
		json = undefined;
	}
	return { status: response.status, json };
};
