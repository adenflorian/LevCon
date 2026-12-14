# LevCon

LevCon is a custom Elgato Stream Deck plugin for controlling Windows audio sessions.

It provides paged per-app volume control, mute toggling, page navigation, and a dedicated action for showing or hiding the system output volume tile.

## Features

- Per-app volume control on Stream Deck keys and dials
- Dial rotation adjusts volume
- Dial press, key press, and touch tap toggle mute
- Paged app/session navigation
- Optional pinned output volume tile
- Global priority list and blacklist matching
- Within each priority group, unmuted active apps come first, followed by muted active apps, then idle apps. Active apps stay alphabetical within each tier for five seconds after their last signal. Idle apps follow in order of last activity.
- Discord voice users (such as the Unicom music bot) get their own slot that sets their Discord user volume while they're in your voice channel
- Windows native audio helper built with .NET and NAudio

## Actions

The plugin currently exposes these Stream Deck actions:

- `Mixer Slot` - shows one paged audio session slot on a key or encoder
- `Page Left` - moves to the previous page of app slots
- `Page Right` - moves to the next page of app slots
- `Toggle Output Volume` - shows or hides the output volume tile

## Global Settings

The `Mixer Slot` property inspector exposes global settings for:

- `Volume curve` - Linear (default) or Logarithmic. Logarithmic maps dial travel exponentially onto Windows volume percentages for finer control near silence, with a minimum 1% change per turn. Displayed values remain Windows volume percentages.
- `Per-app volume curves` - one `app, curve` override per line, such as `spotify, logarithmic`. The first case-insensitive match against the app or executable name wins.
- `Prevent zero app volume` keeps dial changes on multiples of the configured step size and restores zero-volume apps to the lowest positive step. For example, a 2% step uses 2%, 4%, 6%, and so on. If an app's volume limits contain no positive step, the limits take precedence. The global setting defaults to off. Add overrides such as `spotify, on` or `discord voice, off` to control individual apps. Press and tap still toggle mute.
- `Per-app volume limits` - one `app, minimum, maximum` rule per line (for example `spotify, 1, 100`). The first case-insensitive app/process name match wins. Defaults to 0–100. Both limits apply when turning a dial. While the plugin is running, it checks caps every half second, even when the mixer is off-screen. Automatic enforcement preserves mute and leaves volumes below the maximum unchanged. Use `Discord` to cap all Discord sessions or `Discord App` to cap its app audio separately.
- `Step Size` - knob increment size for volume changes
- `Priority List` - preferred app ordering matchers
- `Blacklist` - sessions to exclude from the UI
- `Discord voice users` - one name or user ID per line (default `unicom`); see Discord voice users below

The output volume tile visibility is controlled by the `Toggle Output Volume` action and stored in global settings.

## Discord voice users

When someone matching `Discord voice users` is in your current Discord voice channel, LevCon adds a slot for them.
Turning the dial sets their **Discord user volume** (the same as right-click → User Volume), and pressing toggles your local mute for them.
The slot counts as active while they're speaking, and it disappears when you or they leave the channel.
LevCon's dial covers 0–100%; Discord's 100–200% boost range isn't reachable from the dial.

Discord only allows this through its local RPC for apps you own, so it needs a one-time setup:

1. Create an application at https://discord.com/developers/applications (for example `LevCon`).
2. Under **OAuth2 → Redirects**, add `http://localhost`.
3. Create `%APPDATA%\LevCon\discord.json` with `{ "clientId": "...", "clientSecret": "..." }`.
4. Restart the plugin and click **Authorize** in the prompt Discord shows.

LevCon saves the OAuth tokens to the same file and refreshes them itself, so the prompt only appears once.

## Project Layout

- [src](c:/Users/David/Projects/personal/levcon/src) - TypeScript plugin source
- [helper/LevCon.AudioHelper](c:/Users/David/Projects/personal/levcon/helper/LevCon.AudioHelper) - native Windows audio helper
- [com.david-valachovic.levcon.sdPlugin](c:/Users/David/Projects/personal/levcon/com.david-valachovic.levcon.sdPlugin) - Stream Deck plugin bundle, manifest, layouts, and UI

## Requirements

- Windows 10 or newer
- Stream Deck 7.1 or newer
- Node.js 24
- .NET 8 SDK

## Build

Install dependencies:

```bash
pnpm install
```

Build the helper and plugin bundle:

```bash
pnpm run build
```

Build only the Windows helper:

```bash
pnpm run build:helper
```

Run the watch workflow:

```bash
pnpm run watch
```

The watch script rebuilds the helper, watches the Rollup bundle, and restarts the Stream Deck plugin after each successful build.

## Install an update

Stream Deck runs a **copy** of the plugin in `%APPDATA%\Elgato\StreamDeck\Plugins\com.david-valachovic.levcon.sdPlugin`, not the project folder, so a build alone does not reach the dials.

1. Bump `Version` in `com.david-valachovic.levcon.sdPlugin/manifest.json`.
2. Run `pnpm run build`.
3. Run `pnpm exec streamdeck stop com.david-valachovic.levcon` so the audio helper is not locked.
4. Copy `bin`, `ui`, `imgs`, `layouts` and `manifest.json` from the project's `.sdPlugin` folder into the installed one.
5. Run `pnpm exec streamdeck restart com.david-valachovic.levcon`.

## Development Notes

- The TypeScript plugin entry point is [src/plugin.ts](c:/Users/David/Projects/personal/levcon/src/plugin.ts).
- The main slot rendering/action logic is in [src/actions/mixer-slot.ts](c:/Users/David/Projects/personal/levcon/src/actions/mixer-slot.ts).
- Session enumeration, sorting, filtering, and helper IPC live in [src/services/audio-session-provider.ts](c:/Users/David/Projects/personal/levcon/src/services/audio-session-provider.ts).
- The native helper implementation is in [helper/LevCon.AudioHelper/Program.cs](c:/Users/David/Projects/personal/levcon/helper/LevCon.AudioHelper/Program.cs).

## Plugin Metadata

- Name: `LevCon`
- Plugin UUID: `com.david-valachovic.levcon`
- Description: `Windows Audio Levels Controller`
