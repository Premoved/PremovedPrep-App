import { Injectable, signal } from '@angular/core';

export interface OpeningTreeTarget {
	readonly line: readonly string[];
}

// Provided only beside a Player's Opening Tree (opponent search); cards link only then.
@Injectable()
export class OpeningTreeLink {
	private readonly _target = signal<OpeningTreeTarget | null>(null);

	/** A new object each time, so the same position twice still moves the board. */
	readonly target = this._target.asReadonly();

	open(line: readonly string[]): void {
		this._target.set({ line: [...line] });
	}
}
