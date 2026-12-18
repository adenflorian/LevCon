import { follow, forget } from "../pointer";
import {
	action, KeyAction, KeyDownEvent, SingletonAction, WillAppearEvent, WillDisappearEvent
} from '@elgato/streamdeck';

import { mixerRuntime } from '../services/mixer-runtime';
import { renderPagerAction } from './ui-theme';

type PagerSettings = Record<string, never>;

type PagerActionInstance = KeyAction<PagerSettings>;

export const MIXER_PREVIOUS_UUID = "com.david-valachovic.levcon.mixer.previous";
export const MIXER_NEXT_UUID = "com.david-valachovic.levcon.mixer.next";

@action({ UUID: MIXER_PREVIOUS_UUID })
export class MixerPreviousPageAction extends SingletonAction<PagerSettings> {
	public override async onKeyDown(ev: KeyDownEvent<PagerSettings>): Promise<void> {
		await mixerRuntime.movePage(ev.action.device.id, -1);
	}

	public override async onWillAppear(ev: WillAppearEvent<PagerSettings>): Promise<void> {
		if (!ev.action.isKey()) {
			return;
		}

		const key = ev.action;
		follow(key, () => mixerRuntime.movePage(key.device.id, -1));
		this.registerPager(key, "Prev");
		await this.render(ev.action, "Prev");
	}

	public override onWillDisappear(ev: WillDisappearEvent<PagerSettings>): void {
		forget(ev.action.id);
		mixerRuntime.unregister(ev.action.id);
	}

	private registerPager(action: PagerActionInstance, label: string): void {
		mixerRuntime.registerPager({
			contextId: action.id,
			deviceId: action.device.id,
			refresh: () => this.render(action, label),
		});
	}

	private async render(action: PagerActionInstance, label: string): Promise<void> {
		const summary = await mixerRuntime.getPageSummary(action.device.id);
		await renderPagerAction(action, label, 'left', summary.page + 1, summary.totalPages, summary.hasPrevious);
	}
}

@action({ UUID: MIXER_NEXT_UUID })
export class MixerNextPageAction extends SingletonAction<PagerSettings> {
	public override async onKeyDown(ev: KeyDownEvent<PagerSettings>): Promise<void> {
		await mixerRuntime.movePage(ev.action.device.id, 1);
	}

	public override async onWillAppear(ev: WillAppearEvent<PagerSettings>): Promise<void> {
		if (!ev.action.isKey()) {
			return;
		}

		const key = ev.action;
		follow(key, () => mixerRuntime.movePage(key.device.id, 1));
		this.registerPager(key, "Next");
		await this.render(ev.action, "Next");
	}

	public override onWillDisappear(ev: WillDisappearEvent<PagerSettings>): void {
		forget(ev.action.id);
		mixerRuntime.unregister(ev.action.id);
	}

	private registerPager(action: PagerActionInstance, label: string): void {
		mixerRuntime.registerPager({
			contextId: action.id,
			deviceId: action.device.id,
			refresh: () => this.render(action, label),
		});
	}

	private async render(action: PagerActionInstance, label: string): Promise<void> {
		const summary = await mixerRuntime.getPageSummary(action.device.id);
		await renderPagerAction(action, label, 'right', summary.page + 1, summary.totalPages, summary.hasNext);
	}
}