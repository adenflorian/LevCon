import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Discord app credentials and OAuth tokens. They live in %APPDATA%\LevCon rather than
 * Stream Deck global settings so the property inspector never sees the secret and
 * plugin updates (which replace the installed plugin folder) keep the sign-in.
 */
export type DiscordConfig = {
	clientId?: string;
	clientSecret?: string;
	redirectUri?: string;
	accessToken?: string;
	refreshToken?: string;
	accessTokenExpiresAtMs?: number;
};

export const DEFAULT_REDIRECT_URI = 'http://localhost';

export function discordConfigPath(): string {
	const appData = process.env.APPDATA ?? path.join(process.env.USERPROFILE ?? '.', 'AppData', 'Roaming');
	return path.join(appData, 'LevCon', 'discord.json');
}

export async function readDiscordConfig(): Promise<DiscordConfig> {
	try {
		return JSON.parse(await readFile(discordConfigPath(), 'utf8')) as DiscordConfig;
	} catch {
		return {};
	}
}

export async function writeDiscordConfig(config: DiscordConfig): Promise<void> {
	const filePath = discordConfigPath();
	await mkdir(path.dirname(filePath), { recursive: true });
	await writeFile(filePath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
}
