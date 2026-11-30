import { Injectable, signal } from '@angular/core';

const LATER_KEY = 'premovedprep.unlock.later';

/**
 * The unlock bar's state, shared by the bar and the menu's "Unlock as …" button. "Not now" hides the
 * bar for this tab; the menu's button brings it back, open.
 */
@Injectable({ providedIn: 'root' })
export class UnlockPrompt {
	private readonly later = signal(readLater());

	readonly hidden = this.later.asReadonly();
	readonly expanded = signal(false);

	open(): void {
		this.later.set(false);
		writeLater(false);
		this.expanded.set(true);
	}

	notNow(): void {
		this.later.set(true);
		writeLater(true);
		this.expanded.set(false);
	}
}

function readLater(): boolean {
	try {
		return sessionStorage.getItem(LATER_KEY) === '1';
	} catch {
		return false;
	}
}

function writeLater(later: boolean): void {
	try {
		if (later) {
			sessionStorage.setItem(LATER_KEY, '1');
		} else {
			sessionStorage.removeItem(LATER_KEY);
		}
	} catch {
		// Storage unavailable: remembered for this page only.
	}
}
