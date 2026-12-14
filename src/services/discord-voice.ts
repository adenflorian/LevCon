import type { MixerSession } from '../types/mixer';
import { DEFAULT_REDIRECT_URI, type DiscordConfig, readDiscordConfig, writeDiscordConfig } from './discord-config';
import { DiscordRpcClient } from './discord-rpc-client';

export const DISCORD_USER_SESSION_PREFIX = 'discord-user:';
export const DEFAULT_DISCORD_USER_MATCHERS = ['unicom'];

const RECONNECT_INTERVAL_MS = 15_000;
// If you dismiss Discord's Authorize prompt, wait this long before asking again.
const AUTHORIZE_RETRY_DELAY_MS = 10 * 60_000;
const TOKEN_REFRESH_MARGIN_MS = 60_000;
const OAUTH_SCOPES = ['rpc', 'rpc.voice.read', 'rpc.voice.write'];
const TOKEN_URL = 'https://discord.com/api/oauth2/token';
// Discord's per-user volume runs 0-200%; LevCon's dials and limits stay on 0-100%.
const MAX_LEVCON_VOLUME = 100;
const CHANNEL_EVENTS = ['VOICE_STATE_CREATE', 'VOICE_STATE_UPDATE', 'VOICE_STATE_DELETE', 'SPEAKING_START', 'SPEAKING_STOP'];

type VoiceUser = {
	userId: string;
	displayName: string;
	username: string;
	avatarHash?: string;
	volume: number;
	muted: boolean;
	speaking: boolean;
};

type RpcVoiceState = {
	nick?: string;
	volume?: number;
	mute?: boolean;
	user: { id: string; username: string; global_name?: string | null; avatar?: string | null };
};

/** Tracks your current Discord voice channel and exposes matching users as mixer sessions. */
class DiscordVoiceService {
	private client?: DiscordRpcClient;
	private connecting = false;
	private reconnectTimer?: ReturnType<typeof setInterval>;
	private nextAuthorizePromptAtMs = 0;
	private channelId?: string;
	private matchers = DEFAULT_DISCORD_USER_MATCHERS;
	private readonly usersById = new Map<string, VoiceUser>();
	private readonly avatarDataUriByKey = new Map<string, string>();
	private readonly avatarFetches = new Set<string>();

	public start(): void {
		if (this.reconnectTimer) return;

		void this.connectIfNeeded();
		this.reconnectTimer = setInterval(() => void this.connectIfNeeded(), RECONNECT_INTERVAL_MS);
		this.reconnectTimer.unref();
	}

	public setUserMatchers(matchers: string[] | undefined): void {
		const normalized = Array.isArray(matchers)
			? matchers.map(matcher => String(matcher).trim().toLowerCase()).filter(Boolean)
			: DEFAULT_DISCORD_USER_MATCHERS;
		this.matchers = [...new Set(normalized)];
	}

	public sessions(): MixerSession[] {
		return Array.from(this.usersById.values())
			.filter(user => this.isMatchedUser(user))
			.map(user => this.toSession(user));
	}

	public async setVolume(sessionId: string, levconVolume: number): Promise<number | undefined> {
		const user = this.usersById.get(userIdFromSessionId(sessionId));
		if (!user || !this.client) return undefined;

		const volume = Math.max(0, Math.min(MAX_LEVCON_VOLUME, Math.round(levconVolume)));
		// Match Windows sessions: turning a muted app up also unmutes it.
		const unmute = volume > 0 && user.muted;
		await this.applyUserSettings(user, { volume, ...(unmute ? { mute: false } : {}) });
		return volume;
	}

	public async adjustVolume(sessionId: string, delta: number, targetVolume?: number): Promise<boolean> {
		const user = this.usersById.get(userIdFromSessionId(sessionId));
		if (!user) return false;

		const current = Math.min(MAX_LEVCON_VOLUME, user.volume);
		return (await this.setVolume(sessionId, targetVolume ?? current + delta)) !== undefined;
	}

	public async toggleMute(sessionId: string): Promise<boolean> {
		const user = this.usersById.get(userIdFromSessionId(sessionId));
		if (!user || !this.client) return false;

		await this.applyUserSettings(user, { mute: !user.muted });
		return true;
	}

	private async applyUserSettings(user: VoiceUser, settings: { volume?: number; mute?: boolean }): Promise<void> {
		const result = await this.client!.request<{ volume?: number; mute?: boolean }>('SET_USER_VOICE_SETTINGS', {
			user_id: user.userId,
			...settings,
		});
		user.volume = result?.volume ?? settings.volume ?? user.volume;
		user.muted = result?.mute ?? settings.mute ?? user.muted;
	}

	private isMatchedUser(user: VoiceUser): boolean {
		const haystacks = [user.displayName, user.username, user.userId].map(value => value.toLowerCase());
		return this.matchers.some(matcher => haystacks.some(value => value.includes(matcher)));
	}

	private toSession(user: VoiceUser): MixerSession {
		return {
			id: `${DISCORD_USER_SESSION_PREFIX}${user.userId}`,
			displayName: user.displayName,
			processName: user.username,
			iconDataUri: this.avatarFor(user),
			volume: Math.min(MAX_LEVCON_VOLUME, Math.round(user.volume)),
			muted: user.muted,
			active: true,
			peakValue: user.speaking ? 1 : 0,
		};
	}

	private async connectIfNeeded(): Promise<void> {
		if (this.client || this.connecting) return;

		const config = await readDiscordConfig();
		const hasCredentials = Boolean(config.clientId && config.clientSecret);
		if (!hasCredentials) return;

		this.connecting = true;
		const client = new DiscordRpcClient();
		try {
			client.onClose = () => this.handleDisconnect(client);
			client.onEvent = (event, data) => this.handleEvent(event, data);
			await client.connect(config.clientId!);
			await this.authenticate(client, config);

			this.client = client;
			await client.subscribe('VOICE_CHANNEL_SELECT');
			await this.loadSelectedChannel();
		} catch (error) {
			console.warn('LevCon Discord connection failed:', error);
			client.close();
			this.client = undefined;
		} finally {
			this.connecting = false;
		}
	}

	private handleDisconnect(client: DiscordRpcClient): void {
		if (this.client !== client) return;

		this.client = undefined;
		this.channelId = undefined;
		this.usersById.clear();
	}

	private async authenticate(client: DiscordRpcClient, config: DiscordConfig): Promise<void> {
		const tokenIsFresh = Boolean(config.accessToken) &&
			(config.accessTokenExpiresAtMs ?? 0) > Date.now() + TOKEN_REFRESH_MARGIN_MS;
		if (tokenIsFresh && await tryAuthenticate(client, config.accessToken!)) return;

		if (config.refreshToken) {
			const refreshed = await exchangeToken(config, { grant_type: 'refresh_token', refresh_token: config.refreshToken })
				.catch(error => { console.warn('LevCon Discord token refresh failed:', error); return undefined; });
			if (refreshed && await tryAuthenticate(client, refreshed.accessToken!)) return;
		}

		if (Date.now() < this.nextAuthorizePromptAtMs) {
			throw new Error('Waiting before asking Discord for authorization again');
		}

		// This shows an Authorize prompt inside the Discord app.
		this.nextAuthorizePromptAtMs = Date.now() + AUTHORIZE_RETRY_DELAY_MS;
		const { code } = await client.request<{ code: string }>('AUTHORIZE', {
			client_id: config.clientId,
			scopes: OAUTH_SCOPES,
		});
		const authorized = await exchangeToken(config, {
			grant_type: 'authorization_code',
			code,
			redirect_uri: config.redirectUri ?? DEFAULT_REDIRECT_URI,
		});
		await client.request('AUTHENTICATE', { access_token: authorized.accessToken });
		this.nextAuthorizePromptAtMs = 0;
	}

	private async loadSelectedChannel(): Promise<void> {
		const client = this.client;
		if (!client) return;

		const channel = await client.request<{ id: string; voice_states?: RpcVoiceState[] } | null>('GET_SELECTED_VOICE_CHANNEL');
		const nextChannelId = channel?.id;

		if (this.channelId !== nextChannelId) {
			if (this.channelId) await setChannelSubscriptions(client, 'UNSUBSCRIBE', this.channelId);
			if (nextChannelId) await setChannelSubscriptions(client, 'SUBSCRIBE', nextChannelId);
			this.channelId = nextChannelId;
		}

		this.usersById.clear();
		for (const state of channel?.voice_states ?? []) this.upsertVoiceState(state);
	}

	private handleEvent(event: string, data: any): void {
		switch (event) {
			case 'VOICE_CHANNEL_SELECT':
				void this.loadSelectedChannel().catch(error => console.warn('LevCon Discord channel refresh failed:', error));
				return;
			case 'VOICE_STATE_CREATE':
			case 'VOICE_STATE_UPDATE':
				this.upsertVoiceState(data as RpcVoiceState);
				return;
			case 'VOICE_STATE_DELETE':
				this.usersById.delete((data as RpcVoiceState).user.id);
				return;
			case 'SPEAKING_START':
			case 'SPEAKING_STOP': {
				const user = this.usersById.get(String(data?.user_id));
				if (user) user.speaking = event === 'SPEAKING_START';
				return;
			}
		}
	}

	private upsertVoiceState(state: RpcVoiceState): void {
		if (!state?.user?.id) return;

		const existing = this.usersById.get(state.user.id);
		this.usersById.set(state.user.id, {
			userId: state.user.id,
			displayName: state.nick || state.user.global_name || state.user.username,
			username: state.user.username,
			avatarHash: state.user.avatar ?? undefined,
			volume: state.volume ?? existing?.volume ?? MAX_LEVCON_VOLUME,
			muted: state.mute ?? existing?.muted ?? false,
			speaking: existing?.speaking ?? false,
		});
	}

	private avatarFor(user: VoiceUser): string | undefined {
		const key = `${user.userId}:${user.avatarHash ?? 'default'}`;
		const cached = this.avatarDataUriByKey.get(key);
		if (cached || this.avatarFetches.has(key)) return cached;

		this.avatarFetches.add(key);
		void fetchAvatarDataUri(user)
			.then(dataUri => this.avatarDataUriByKey.set(key, dataUri))
			.catch(error => console.warn('LevCon Discord avatar fetch failed:', error));
		return undefined;
	}
}

export function isDiscordUserSessionId(sessionId: string): boolean {
	return sessionId.startsWith(DISCORD_USER_SESSION_PREFIX);
}

function userIdFromSessionId(sessionId: string): string {
	return sessionId.slice(DISCORD_USER_SESSION_PREFIX.length);
}

async function setChannelSubscriptions(client: DiscordRpcClient, command: 'SUBSCRIBE' | 'UNSUBSCRIBE', channelId: string): Promise<void> {
	await Promise.all(CHANNEL_EVENTS.map(event => client.request(command, { channel_id: channelId }, event)));
}

async function tryAuthenticate(client: DiscordRpcClient, accessToken: string): Promise<boolean> {
	try {
		await client.request('AUTHENTICATE', { access_token: accessToken });
		return true;
	} catch {
		return false;
	}
}

async function exchangeToken(config: DiscordConfig, grant: Record<string, string>): Promise<DiscordConfig> {
	const response = await fetch(TOKEN_URL, {
		method: 'POST',
		headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams({ client_id: config.clientId!, client_secret: config.clientSecret!, ...grant }),
	});
	if (!response.ok) {
		throw new Error(`Discord token exchange failed (${response.status}): ${await response.text()}`);
	}

	const token = await response.json() as { access_token: string; refresh_token: string; expires_in: number };
	const nextConfig: DiscordConfig = {
		...config,
		accessToken: token.access_token,
		refreshToken: token.refresh_token,
		accessTokenExpiresAtMs: Date.now() + token.expires_in * 1000,
	};
	await writeDiscordConfig(nextConfig);
	Object.assign(config, nextConfig);
	return nextConfig;
}

async function fetchAvatarDataUri(user: VoiceUser): Promise<string> {
	const url = user.avatarHash
		? `https://cdn.discordapp.com/avatars/${user.userId}/${user.avatarHash}.png?size=128`
		: `https://cdn.discordapp.com/embed/avatars/${Number(BigInt(user.userId) >> 22n) % 6}.png`;
	const response = await fetch(url);
	if (!response.ok) throw new Error(`Avatar request failed (${response.status})`);

	const bytes = Buffer.from(await response.arrayBuffer());
	return `data:image/png;base64,${bytes.toString('base64')}`;
}

export const discordVoice = new DiscordVoiceService();
