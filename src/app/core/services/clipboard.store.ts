import { Injectable, computed, signal } from '@angular/core';
import { CollectionKind } from '../models/collection.model';

export type ClipboardScope = 'COLLECTIONS' | 'ITEMS';

export interface LocalClipboardCollection {
	readonly id: string;
	readonly kind: CollectionKind;
}

export interface ClipboardContents {
	readonly scope: ClipboardScope;
	readonly copy: boolean;
	readonly ids: readonly number[];
	readonly label: string;
	// From a local file: no server ids, so PGN is what both paste targets accept.
	readonly pgn?: string;
	// A cut removes the originals only if they still match these PGNs.
	readonly from?: {
		readonly collectionId: string;
		readonly entryIds: readonly string[];
		readonly pgns?: readonly string[];
	};
	readonly localCollections?: readonly LocalClipboardCollection[];
}

@Injectable({ providedIn: 'root' })
export class ClipboardStore {
	private readonly _contents = signal<ClipboardContents | null>(null);

	readonly contents = this._contents.asReadonly();
	readonly isEmpty = computed(() => this._contents() === null);

	put(scope: ClipboardScope, ids: readonly number[], copy: boolean, label: string): void {
		if (ids.length === 0) {
			return;
		}
		this._contents.set({ scope, copy, ids: [...ids], label });
	}

	putGames(pgn: string, copy: boolean, label: string, from: ClipboardContents['from']): void {
		if (pgn.trim().length === 0) {
			return;
		}
		this._contents.set({ scope: 'ITEMS', copy, ids: [], label, pgn, from });
	}

	putCollections(
		ids: readonly number[],
		local: readonly LocalClipboardCollection[],
		copy: boolean,
		label: string,
	): void {
		if (ids.length === 0 && local.length === 0) {
			return;
		}
		this._contents.set({
			scope: 'COLLECTIONS',
			copy,
			ids: [...ids],
			label,
			localCollections: local.length > 0 ? [...local] : undefined,
		});
	}

	putLocalCollections(collections: readonly LocalClipboardCollection[], label: string): void {
		if (collections.length === 0) {
			return;
		}
		this._contents.set({ scope: 'COLLECTIONS', copy: true, ids: [], label, localCollections: [...collections] });
	}

	take(scope: ClipboardScope): ClipboardContents | null {
		const contents = this._contents();
		return contents && contents.scope === scope ? contents : null;
	}

	consumed(): void {
		if (this._contents()?.copy === false) {
			this._contents.set(null);
		}
	}

	clear(): void {
		this._contents.set(null);
	}
}
