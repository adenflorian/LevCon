export type MixerSession = {
	id: string;
	displayName: string;
	iconDataUri?: string;
	processName: string;
	processId?: number;
	processCommandLine?: string;
	isOutputVolume?: boolean;
	sessionIdentifier?: string;
	sessionInstanceIdentifier?: string;
	groupingParam?: string;
	state?: string;
	peakValue?: number;
	isSystemSoundsSession?: boolean;
	shortDisplayName?: string;
	volume: number;
	muted: boolean;
	active: boolean;
	lastAudibleAt?: number;
	recentlyActive?: boolean;
};

export type MixerSlotSettings = Record<string, never>;

export type MixerGlobalSettings = {
	stepSize?: number;
	volumeCurve?: "linear" | "logarithmic";
	volumeCurves?: { matcher: string; curve: "linear" | "logarithmic" }[];
	volumeLimits?: { matcher: string; min: number; max: number }[];
	preventZeroVolume?: boolean;
	zeroVolumeOverrides?: { matcher: string; preventZero: boolean }[];
	priorityMatchers?: string[];
	blacklistMatchers?: string[];
	showOutputVolume?: boolean;
	discordUsers?: string[];
};

export type MixerViewModel = {
	page: number;
	totalPages: number;
	session?: MixerSession;
	sessionCount: number;
	slotCount: number;
};
