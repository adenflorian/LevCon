import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { access } from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

import type { MixerGlobalSettings, MixerSession } from "../types/mixer";
import { discordVoice, isDiscordUserSessionId } from './discord-voice';
import { protectedVolumeBounds } from './volume-curve';

import { resolveVolumeLimits, type VolumeLimit } from './volume-limits';

const INACTIVE_ICON_DELAY_MS = 5_000;
const PEAK_ACTIVITY_THRESHOLD = 0.001;
const VOLUME_CAP_REFRESH_INTERVAL_MS = 500;
let showOutputVolume = true;
let sessionPriorityMatchers: string[] = [];
const DEFAULT_BLACKLIST_MATCHERS = ["system sounds"];
let sessionBlacklistMatchers: string[] = DEFAULT_BLACKLIST_MATCHERS;

type HelperListResponse = {
	endpoint: MixerSession;
	sessions: MixerSession[];
};

type HelperMutationResponse = {
	ok: boolean;
	volume?: number;
};

type HelperRequest = {
	command: "list" | "adjust-volume" | "limit-volume" | "restore-zero" | "toggle-mute";
	id?: string;
	delta?: number;
	min?: number;
	max?: number;
	preventZero?: boolean;
	targetVolume?: number;
};

type HelperErrorResponse = {
	error: string;
};

type PendingHelperResponse = {
	resolve: (value: any) => void;
	reject: (reason?: unknown) => void;
};

export class AudioSessionProvider {
	readonly mode = "helper";
	private volumeLimits: VolumeLimit[] = [];
	private zeroVolumeSettings: MixerGlobalSettings = {};
	private zeroVolumeStepSize = 5;
	private volumeCapTimer?: ReturnType<typeof setInterval>;

	public setVolumeLimits(rules: VolumeLimit[] | undefined): void {
		this.volumeLimits = Array.isArray(rules) ? rules : [];
		this.updateVolumeMonitor();
	}

	public setZeroVolumeSettings(settings: MixerGlobalSettings, stepSize: number): void {
		this.zeroVolumeSettings = settings;
		this.zeroVolumeStepSize = stepSize;
		this.updateVolumeMonitor();
	}

	public preventsZeroVolume(session: MixerSession | undefined, max: number): boolean {
		if (!session || session.isOutputVolume || max === 0) return false;
		const rule = this.zeroVolumeOverrides().find(rule => {
			if (typeof rule?.matcher !== "string" || typeof rule.preventZero !== "boolean") return false;
			const matcher = rule.matcher.trim().toLowerCase();
			return matcher && [session.displayName, session.processName].some(name => name.toLowerCase().includes(matcher));
		});
		return rule?.preventZero ?? (this.zeroVolumeSettings.preventZeroVolume === true);
	}

	private zeroVolumeOverrides(): NonNullable<MixerGlobalSettings["zeroVolumeOverrides"]> {
		const rules = this.zeroVolumeSettings.zeroVolumeOverrides;
		return Array.isArray(rules) ? rules : [];
	}

	private updateVolumeMonitor(): void {
		const protectsZero = this.zeroVolumeSettings.preventZeroVolume === true ||
			this.zeroVolumeOverrides().some(rule => rule?.preventZero === true);
		if (protectsZero || this.volumeLimits.some(rule => typeof rule?.matcher === "string" && rule.matcher.trim() &&
			Number.isFinite(rule.max) && Math.round(rule.max) < 100)) {
			this.volumeCapTimer ??= setInterval(() => this.refreshInBackground(), VOLUME_CAP_REFRESH_INTERVAL_MS).unref();
		} else {
			clearInterval(this.volumeCapTimer);
			this.volumeCapTimer = undefined;
		}
	}

	public getVolumeLimits(sessionId: string): { min: number; max: number } {
		return resolveVolumeLimits(this.cachedSessions?.find(session => session.id === sessionId), this.volumeLimits);
	}

	private helperExecutablePath?: string;
	private readonly lastActiveAtBySessionId = new Map<string, number>();
	private readonly optimisticStateBySessionId = new Map<string, { volume?: number; muted?: boolean }>();
	private cachedSessions?: MixerSession[];
	private inFlightSessions?: Promise<MixerSession[]>;
	private helperProcess?: ChildProcessWithoutNullStreams;
	private helperStdout?: readline.Interface;
	private helperStderr = "";
	private helperRequestChain = Promise.resolve();
	private pendingHelperResponses: PendingHelperResponse[] = [];

	public async listSessions(): Promise<MixerSession[]> {
		if (this.cachedSessions) {
			this.refreshInBackground();
			return this.cachedSessions;
		}

		return this.refreshSessions();
	}

	public setPriorityMatchers(matchers: string[] | undefined): void {
		sessionPriorityMatchers = normalizePriorityMatchers(matchers);
		this.cachedSessions = undefined;
	}

	public setBlacklistMatchers(matchers: string[] | undefined): void {
		sessionBlacklistMatchers = normalizeBlacklistMatchers(matchers);
		this.cachedSessions = undefined;
	}

	public setShowOutputVolume(visible: boolean | undefined): void {
		showOutputVolume = visible ?? true;
		this.cachedSessions = undefined;
	}

	public isOutputVolumeVisible(): boolean {
		return showOutputVolume;
	}

	public applyOptimisticVolumeChange(sessionId: string, delta: number): void {
		const current = this.optimisticStateBySessionId.get(sessionId);
		const { min, max } = this.getVolumeLimits(sessionId);
		const nextVolume = Math.max(min, Math.min(max, (current?.volume ?? 0) + delta));
		this.optimisticStateBySessionId.set(sessionId, {
			...current,
			volume: nextVolume,
			muted: nextVolume > 0 ? false : current?.muted,
		});
		this.updateCachedSession(sessionId, (session) => ({
			...session,
			volume: nextVolume,
			muted: nextVolume > 0 ? false : session.muted,
		}));
	}

	public setOptimisticSessionState(session: MixerSession): void {
		this.optimisticStateBySessionId.set(session.id, {
			volume: session.volume,
			muted: session.muted,
		});
		this.updateCachedSession(session.id, () => ({
			...session,
		}));
	}

	public async adjustVolume(sessionId: string, delta: number, targetVolume?: number): Promise<boolean> {
		if (isDiscordUserSessionId(sessionId)) {
			return this.settleMutation(sessionId, await discordVoice.adjustVolume(sessionId, delta, targetVolume).catch(logDiscordError));
		}

		const limits = this.getVolumeLimits(sessionId);
		const session = this.cachedSessions?.find(session => session.id === sessionId);
		const response = await this.runHelper<HelperMutationResponse>({
			command: "adjust-volume",
			id: sessionId,
			delta,
			...limits,
			preventZero: this.preventsZeroVolume(session, limits.max),
			targetVolume,
		});

		return this.settleMutation(sessionId, response.ok);
	}

	public async toggleMute(sessionId: string): Promise<boolean> {
		if (isDiscordUserSessionId(sessionId)) {
			return this.settleMutation(sessionId, await discordVoice.toggleMute(sessionId).catch(logDiscordError));
		}

		const response = await this.runHelper<HelperMutationResponse>({
			command: "toggle-mute",
			id: sessionId,
		});

		return this.settleMutation(sessionId, response.ok);
	}

	private async settleMutation(sessionId: string, ok: boolean): Promise<boolean> {
		if (!ok) {
			this.optimisticStateBySessionId.delete(sessionId);
		}

		await this.refreshAllSessionCaches();

		return ok;
	}

	private refreshSessions(): Promise<MixerSession[]> {
		if (this.inFlightSessions) {
			return this.inFlightSessions;
		}

		const nextFetch = this.fetchSessions()
			.finally(() => {
				this.inFlightSessions = undefined;
			});

		this.inFlightSessions = nextFetch;
		return nextFetch;
	}

	private refreshInBackground(): void {
		if (!this.inFlightSessions) {
			void this.refreshSessions().catch(error => console.warn("LevCon audio refresh failed:", error));
		}
	}

	private async fetchSessions(): Promise<MixerSession[]> {
		const response = await this.runHelper<HelperListResponse>({
			command: "list",
		});
		// Match role labels before UI filtering or optimistic volume can hide a reset.
		const observedSessions = labelSessions([response.endpoint, ...response.sessions, ...discordVoice.sessions()]);
		for (const session of observedSessions) {
			const { min, max } = resolveVolumeLimits(session, this.volumeLimits);
			const shouldRestore = session.volume === 0 && this.preventsZeroVolume(session, max);
			if (!shouldRestore && session.volume <= max) continue;

			let request: HelperRequest = { command: "limit-volume", id: session.id, max };
			let targetVolume = max;
			if (shouldRestore) {
				targetVolume = protectedVolumeBounds(this.zeroVolumeStepSize, min, max).min;
				request = { command: "restore-zero", id: session.id, min: targetVolume };
			}

			const result = await this.enforceVolume(session.id, request, targetVolume).catch(error => {
				console.warn("LevCon automatic volume adjustment failed:", error);
			});
			if (result?.ok) {
				session.volume = result.volume ?? targetVolume;
				const optimistic = this.optimisticStateBySessionId.get(session.id);
				if (shouldRestore && optimistic?.volume === 0) optimistic.volume = session.volume;
				if (optimistic?.volume !== undefined && optimistic.volume > max) {
					optimistic.volume = max;
				}
			}
		}
		const sessions = visibleSessions(this.decorateRecentActivity(this.applyOptimisticState(observedSessions)));
		this.cachedSessions = sessions;
		return sessions;
	}

	private async enforceVolume(sessionId: string, request: HelperRequest, targetVolume: number): Promise<HelperMutationResponse> {
		if (!isDiscordUserSessionId(sessionId)) {
			return this.runHelper<HelperMutationResponse>(request);
		}

		const volume = await discordVoice.setVolume(sessionId, targetVolume);
		return { ok: volume !== undefined, volume };
	}

	private async refreshAllSessionCaches(): Promise<void> {
		await this.refreshSessions();
	}

	private async resolveHelperPath(): Promise<string> {
		if (this.helperExecutablePath) {
			return this.helperExecutablePath;
		}

		const candidates = [
			path.resolve(process.cwd(), "com.david-valachovic.levcon.sdPlugin", "bin", "audio-helper", "LevCon.AudioHelper.exe"),
			path.resolve(process.cwd(), "bin", "audio-helper", "LevCon.AudioHelper.exe"),
			path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../com.david-valachovic.levcon.sdPlugin/bin/audio-helper/LevCon.AudioHelper.exe"),
		];

		for (const candidate of candidates) {
			try {
				await access(candidate);
				this.helperExecutablePath = candidate;
				return candidate;
			} catch {
				// Try the next candidate.
			}
		}

		throw new Error(`LevCon audio helper executable not found. Expected one of: ${candidates.join(", ")}`);
	}

	private async runHelper<T>(request: HelperRequest): Promise<T> {
		const runRequest = async (): Promise<T> => {
			const child = await this.ensureHelperProcess();

			return new Promise<T>((resolve, reject) => {
				const pendingResponse: PendingHelperResponse = { resolve, reject };
				this.pendingHelperResponses.push(pendingResponse);
				child.stdin.write(`${JSON.stringify(request)}\n`, (error) => {
					if (!error) {
						return;
					}

					const index = this.pendingHelperResponses.indexOf(pendingResponse);
					if (index >= 0) {
						this.pendingHelperResponses.splice(index, 1);
					}
					reject(error);
				});
			});
		};

		const nextRequest = this.helperRequestChain.then(runRequest, runRequest);
		this.helperRequestChain = nextRequest.then(() => undefined, () => undefined);
		return nextRequest;
	}

	private async ensureHelperProcess(): Promise<ChildProcessWithoutNullStreams> {
		if (this.helperProcess && !this.helperProcess.killed && this.helperProcess.exitCode === null) {
			return this.helperProcess;
		}

		const helperPath = await this.resolveHelperPath();
		const child = spawn(helperPath, ["serve"], {
			windowsHide: true,
			stdio: ["pipe", "pipe", "pipe"],
		});

		this.helperProcess = child;
		this.helperStderr = "";
		this.helperStdout?.close();
		this.helperStdout = readline.createInterface({ input: child.stdout });
		this.helperStdout.on("line", (line) => {
			const pendingResponse = this.pendingHelperResponses.shift();
			if (!pendingResponse) {
				return;
			}

			try {
				const message = JSON.parse(line) as unknown;
				if (typeof message === "object" && message && "error" in message) {
					pendingResponse.reject(new Error((message as HelperErrorResponse).error));
					return;
				}

				pendingResponse.resolve(message);
			} catch (error) {
				pendingResponse.reject(error);
			}
		});

		child.stderr.on("data", (chunk) => {
			this.helperStderr += chunk.toString();
		});

		const resetHelper = (error: Error): void => {
			if (this.helperProcess !== child) {
				return;
			}
			this.helperProcess = undefined;
			this.helperStdout?.close();
			this.helperStdout = undefined;

			while (this.pendingHelperResponses.length > 0) {
				this.pendingHelperResponses.shift()?.reject(error);
			}
		};
		child.on("error", resetHelper);
		child.stdin.on("error", resetHelper);
		child.on("exit", (code, signal) => {
			const reason = this.helperStderr.trim() || `Helper exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"}).`;
			resetHelper(new Error(reason));
		});

		return child;
	}

	private decorateRecentActivity(sessions: MixerSession[]): MixerSession[] {
		const now = Date.now();
		const liveSessionIds = new Set<string>();

		const nextSessions = sessions.map((session) => {
			liveSessionIds.add(session.id);
			const audiblyActive = isAudiblyActive(session);
			const lastActiveAt = audiblyActive ? now : this.lastActiveAtBySessionId.get(session.id);

			if (audiblyActive) {
				this.lastActiveAtBySessionId.set(session.id, now);
			}

			return {
				...session,
				lastAudibleAt: session.isOutputVolume ? now : lastActiveAt,
				recentlyActive: session.isOutputVolume || audiblyActive || (lastActiveAt !== undefined && now - lastActiveAt < INACTIVE_ICON_DELAY_MS),
			};
		});

		for (const [sessionId, lastActiveAt] of this.lastActiveAtBySessionId.entries()) {
			if (!liveSessionIds.has(sessionId) && now - lastActiveAt >= INACTIVE_ICON_DELAY_MS) {
				this.lastActiveAtBySessionId.delete(sessionId);
			}
		}

		return nextSessions;
	}

	private applyOptimisticState(sessions: MixerSession[]): MixerSession[] {
		return sessions.map((session) => {
			const optimisticState = this.optimisticStateBySessionId.get(session.id);
			if (!optimisticState) {
				return session;
			}

			if (optimisticState.volume === session.volume && optimisticState.muted === session.muted) {
				this.optimisticStateBySessionId.delete(session.id);
				return session;
			}

			return {
				...session,
				volume: optimisticState.volume ?? session.volume,
				muted: optimisticState.muted ?? session.muted,
			};
		});
	}

	private updateCachedSession(sessionId: string, updater: (session: MixerSession) => MixerSession): void {
		if (!this.cachedSessions) {
			return;
		}

		let changed = false;
		const nextSessions = this.cachedSessions.map((session) => {
			if (session.id !== sessionId) {
				return session;
			}

			changed = true;
			return updater(session);
		});

		if (changed) {
			this.cachedSessions = nextSessions;
		}
	}
}

export const audioSessionProvider = new AudioSessionProvider();

export function normalizeSessions(sessions: MixerSession[]): MixerSession[] {
	return visibleSessions(labelSessions(sessions));
}

function labelSessions(sessions: MixerSession[]): MixerSession[] {
	const pinnedOutput = sessions.find((session) => session.isOutputVolume);
	const appSessions = sessions.filter((session) => !session.isOutputVolume);
	const groups = new Map<string, MixerSession[]>();

	for (const session of appSessions) {
		const key = normalizeKey(baseLabel(session));
		const group = groups.get(key);
		if (group) {
			group.push(session);
		} else {
			groups.set(key, [session]);
		}
	}

	const normalizedApps = appSessions.map((session) => {
		const key = normalizeKey(baseLabel(session));
		const group = groups.get(key) ?? [session];
		const discordLabels = discordSessionLabels(session, group);
		if (discordLabels) {
			return { ...session, ...discordLabels };
		}

		if (group.length === 1) {
			return {
				...session,
				displayName: baseLabel(session),
				shortDisplayName: compactLabel(baseLabel(session)),
			};
		}

		const suffix = duplicateSuffix(session, group);
		const label = `${baseLabel(session)} (${suffix})`;

		return {
			...session,
			displayName: label,
			shortDisplayName: compactLabel(baseLabel(session), suffix),
		};
	});

	if (!pinnedOutput) {
		return normalizedApps;
	}

	return [{
		...pinnedOutput,
		displayName: "Output Volume",
		shortDisplayName: "Output",
		recentlyActive: true,
	}, ...normalizedApps];
}

function visibleSessions(sessions: MixerSession[]): MixerSession[] {
	const visible = sessions.filter(session =>
		(!session.isOutputVolume || showOutputVolume) && !isBlacklistedSession(session));
	const output = visible.find(session => session.isOutputVolume);
	const apps = visible.filter(session => !session.isOutputVolume).sort(compareSessions);
	return output ? [output, ...apps] : apps;
}

function baseLabel(session: MixerSession): string {
	const label = session.displayName.trim() || session.processName.trim() || "Session";
	return label.replace(/\.exe$/i, "");
}

function compactLabel(label: string, suffix?: string): string {
	if (!suffix) {
		return label.length <= 8 ? label : label.slice(0, 8);
	}

	const separator = " ";
	const available = Math.max(1, 8 - suffix.length - separator.length);
	return `${label.slice(0, available)}${separator}${suffix}`;
}

function duplicateSuffix(session: MixerSession, group: MixerSession[]): string {
	const orderedGroup = [...group].sort(compareDuplicateSessions);
	const index = orderedGroup.findIndex((candidate) => candidate.id === session.id);
	return `${index + 1}`;
}

function discordSessionLabels(session: MixerSession, group: MixerSession[]): { displayName: string; shortDisplayName: string } | undefined {
	if (!isDiscordSession(session)) {
		return undefined;
	}

	const role = discordRole(session.processCommandLine);
	if (!role) {
		return undefined;
	}

	const orderedGroup = [...group].sort(compareDuplicateSessions);
	const matchingRole = orderedGroup.filter((candidate) => isDiscordSession(candidate) && discordRole(candidate.processCommandLine) === role);
	const index = matchingRole.findIndex((candidate) => candidate.id === session.id);
	const suffix = matchingRole.length > 1 ? ` ${index + 1}` : "";

	if (role === "app") {
		return {
			displayName: `Discord App${suffix}`,
			shortDisplayName: `D App${suffix}`,
		};
	}

	return {
		displayName: `Discord Voice${suffix}`,
		shortDisplayName: `D Vc${suffix}`,
	};
}

function isDiscordSession(session: MixerSession): boolean {
	return normalizeKey(baseLabel(session)) === "discord" || normalizeKey(session.processName).replace(/\.exe$/i, "") === "discord";
}

function discordRole(processCommandLine: string | undefined): "app" | "voice" | undefined {
	const commandLine = normalizeKey(processCommandLine ?? "");
	if (!commandLine) {
		return undefined;
	}

	if (commandLine.includes("--utility-sub-type=audio.mojom.audioservice")) {
		return "app";
	}

	if (commandLine.includes("--type=renderer")) {
		return "voice";
	}

	return undefined;
}

function compareDuplicateSessions(left: MixerSession, right: MixerSession): number {
	const processIdComparison = compareNumber(left.processId, right.processId);
	if (processIdComparison !== 0) {
		return processIdComparison;
	}

	const sessionIdentifierComparison = compareText(left.sessionIdentifier, right.sessionIdentifier);
	if (sessionIdentifierComparison !== 0) {
		return sessionIdentifierComparison;
	}

	return compareText(left.id, right.id);
}

function compareNumber(left: number | undefined, right: number | undefined): number {
	return (left ?? Number.MAX_SAFE_INTEGER) - (right ?? Number.MAX_SAFE_INTEGER);
}

function compareText(left: string | undefined, right: string | undefined): number {
	return (left ?? "").localeCompare(right ?? "");
}

function normalizeKey(value: string): string {
	return value.trim().toLowerCase();
}

function compareSessions(left: MixerSession, right: MixerSession): number {
	const systemRank = compareBooleanRank(isSystemSession(left), isSystemSession(right));
	if (systemRank !== 0) {
		return systemRank;
	}

	const priorityComparison = comparePriorityRank(left, right);
	if (priorityComparison !== 0) {
		return priorityComparison;
	}

	// Hold activity for five seconds so brief gaps do not reshuffle concurrent apps.
	// Within that group, use stable identity rather than each audio peak's timestamp.
	const activityRank = compareBooleanRank(left.recentlyActive === true, right.recentlyActive === true);
	if (activityRank !== 0) {
		return activityRank;
	}

	// Windows can report peaks even when the session is muted.
	if (left.recentlyActive && right.recentlyActive) {
		const muteRank = compareBooleanRank(!left.muted, !right.muted);
		if (muteRank !== 0) {
			return muteRank;
		}
	} else {
		const recencyRank = (right.lastAudibleAt ?? 0) - (left.lastAudibleAt ?? 0);
		if (recencyRank !== 0) {
			return recencyRank;
		}
	}

	const labelRank = baseLabel(left).localeCompare(baseLabel(right), undefined, { sensitivity: "base" });
	if (labelRank !== 0) {
		return labelRank;
	}

	const processRank = left.processName.localeCompare(right.processName, undefined, { sensitivity: "base" });
	if (processRank !== 0) {
		return processRank;
	}

	const pidRank = (left.processId ?? Number.MAX_SAFE_INTEGER) - (right.processId ?? Number.MAX_SAFE_INTEGER);
	if (pidRank !== 0) {
		return pidRank;
	}

	return left.id.localeCompare(right.id, undefined, { sensitivity: "base" });
}

function compareBooleanRank(left: boolean, right: boolean): number {
	if (left === right) {
		return 0;
	}

	return left ? -1 : 1;
}

function comparePriorityRank(left: MixerSession, right: MixerSession): number {
	const leftRank = priorityRank(left);
	const rightRank = priorityRank(right);

	if (leftRank === rightRank) {
		return 0;
	}

	return leftRank - rightRank;
}

function priorityRank(session: MixerSession): number {
	const haystacks = [session.displayName, baseLabel(session), session.processName]
		.map((value) => normalizeKey(value))
		.filter(Boolean);

	for (let index = 0; index < sessionPriorityMatchers.length; index += 1) {
		const matcher = sessionPriorityMatchers[index];
		if (haystacks.some((value) => value.includes(matcher))) {
			return index;
		}
	}

	return Number.MAX_SAFE_INTEGER;
}

function isSystemSession(session: MixerSession): boolean {
	if (session.isSystemSoundsSession) {
		return true;
	}

	const normalizedDisplayName = normalizeKey(session.displayName);
	const normalizedShortName = normalizeKey(session.shortDisplayName ?? "");
	return normalizedDisplayName === "system sounds" || normalizedShortName === "system";
}

function normalizePriorityMatchers(matchers: string[] | undefined): string[] {
	if (!matchers) {
		return [];
	}

	return [...new Set(matchers.map((matcher) => normalizeKey(matcher)).filter(Boolean))];
}

function normalizeBlacklistMatchers(matchers: string[] | undefined): string[] {
	if (!matchers) {
		return [...DEFAULT_BLACKLIST_MATCHERS];
	}

	return [...new Set(matchers.map((matcher) => normalizeKey(matcher)).filter(Boolean))];
}

function isBlacklistedSession(session: MixerSession): boolean {
	if (sessionBlacklistMatchers.length === 0) {
		return false;
	}

	const haystacks = [
		session.displayName,
		baseLabel(session),
		session.shortDisplayName ?? "",
		session.processName,
	].map((value) => normalizeKey(value)).filter(Boolean);

	if (session.isOutputVolume) {
		haystacks.push("output", "output volume");
	}

	if (isSystemSession(session)) {
		haystacks.push("system sounds", "system");
	}

	return sessionBlacklistMatchers.some((matcher) => haystacks.some((value) => value.includes(matcher)));
}

function logDiscordError(error: unknown): false {
	console.warn("LevCon Discord voice change failed:", error);
	return false;
}

function isAudiblyActive(session: MixerSession): boolean {
	return (session.peakValue ?? 0) > PEAK_ACTIVITY_THRESHOLD;
}
