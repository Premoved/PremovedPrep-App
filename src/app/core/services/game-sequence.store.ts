import { Injectable } from '@angular/core';

const KEY = 'premovedprep.gameSequence';
const KEPT = 1000;

export interface GameSequence {
	readonly db: string;
	readonly ids: readonly string[];
}

/** Last search's games, for Previous/Next on the board; in localStorage to survive a reload. */
@Injectable({ providedIn: 'root' })
export class GameSequenceStore {
	remember(db: string, ids: readonly (number | string)[]): void {
		try {
			localStorage.setItem(KEY, JSON.stringify({ db, ids: ids.slice(0, KEPT).map(String) }));
		} catch {
			// Storage unavailable: no Previous and Next for these games.
		}
	}

	read(): GameSequence | null {
		try {
			const value = JSON.parse(localStorage.getItem(KEY) ?? 'null');
			return value && typeof value.db === 'string' && Array.isArray(value.ids) ? (value as GameSequence) : null;
		} catch {
			return null;
		}
	}
}
