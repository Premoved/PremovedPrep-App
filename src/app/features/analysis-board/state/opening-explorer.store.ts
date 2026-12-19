import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { OpeningTree, OpeningTreeMove, EMPTY_OPENING_TREE } from '../../../core/models/opening-tree.model';
import { OpponentScope } from '../../../core/models/search.model';
import { AgentBridgeService, queryChannel } from '../../../core/agent/agent-bridge.service';
import { AgentSelectionStore } from '../../../core/agent/agent-selection.store';
import { OpeningExplorerService } from '../../../core/services/opening-explorer.service';
import { SearchApiService } from '../../../core/services/search-api.service';
import { MoveTreeStore } from './move-tree.store';

const POSITION_SETTLE_MS = 150;

export type ExplorerStatus = 'idle' | 'loading' | 'ready' | 'error';

@Injectable()
export class OpeningExplorerStore {
	private readonly api = inject(OpeningExplorerService);
	private readonly search = inject(SearchApiService);
	private readonly tree = inject(MoveTreeStore);
	private readonly selection = inject(AgentSelectionStore);
	private readonly bridge = inject(AgentBridgeService);

	private readonly _scope = signal<OpponentScope | null>(null);
	readonly scope = this._scope.asReadonly();

	private readonly _active = signal(false);
	private readonly _status = signal<ExplorerStatus>('idle');
	private readonly _data = signal<OpeningTree>(EMPTY_OPENING_TREE);
	private readonly _error = signal<string | null>(null);

	readonly status = this._status.asReadonly();
	readonly error = this._error.asReadonly();

	readonly moves = computed<readonly OpeningTreeMove[]>(() => this._data().moves);
	readonly totals = computed(() => this._data());

	readonly isEmpty = computed(() => this._status() === 'ready' && this._data().moves.length === 0);

	readonly noDatabase = computed(() => (this._scope() ? this.selection.noDatabase() : this.selection.noPositions()));

	private readonly cache = new Map<string, OpeningTree>();
	private static readonly CACHE_LIMIT = 200;

	// Monotonic: only the newest request may write the signals below.
	private requestId = 0;

	private readonly channel = queryChannel('opening-tree');
	private settle: ReturnType<typeof setTimeout> | null = null;

	private readFrom: string | null = null;

	private chosen(): string {
		return `${this.selection.database()?.id ?? null} ${this.selection.positions()?.id ?? null}`;
	}

	constructor() {
		// Keyed on resolved databases: stored ids resolve to null until the catalogue loads.
		effect(() => {
			const chosen = this.chosen();
			untracked(() => {
				if (chosen === this.readFrom) {
					return;
				}
				this.readFrom = chosen;
				this.cache.clear();
			});
		});

		effect(() => {
			// Read first: a closed tab must not track the position.
			if (!this._active()) {
				return;
			}

			// Waits for the local catalogue; earlier it would query the server's archive instead.
			if (this.bridge.embedded() && !this.bridge.catalogueLoaded()) {
				return;
			}

			if (this.noDatabase()) {
				untracked(() => this.clear());
				return;
			}

			const chosen = this.chosen();
			untracked(() => {
				if (chosen !== this.readFrom) {
					this.readFrom = chosen;
					this.cache.clear();
				}
			});

			this.load(this.tree.currentNode().fen);
		});
	}

	setActive(active: boolean): void {
		this._active.set(active);
	}

	setScope(scope: OpponentScope | null): void {
		if (sameScope(this._scope(), scope)) {
			return;
		}
		this.cache.clear();
		this._scope.set(scope);
	}

	private clear(): void {
		this.cancelSettle();
		this.requestId++;
		this._data.set(EMPTY_OPENING_TREE);
		this._error.set(null);
		this._status.set('idle');
	}

	private load(fen: string): void {
		this.cancelSettle();
		const cached = this.cache.get(fen);
		if (cached) {
			this.requestId++;
			this._data.set(cached);
			this._error.set(null);
			this._status.set('ready');
			return;
		}

		const id = ++this.requestId;
		this._status.set('loading');
		this._error.set(null);

		const scope = this._scope();
		if (scope) {
			this.settle = setTimeout(() => {
				this.settle = null;
				this.request(fen, id);
			}, POSITION_SETTLE_MS);
			return;
		}
		this.request(fen, id);
	}

	private cancelSettle(): void {
		if (this.settle !== null) {
			clearTimeout(this.settle);
			this.settle = null;
		}
	}

	private request(fen: string, id: number): void {
		const scope = this._scope();
		const request$ = scope
			? this.search.opponentOpeningTree(scope, fen, this.channel)
			: this.api.openingTree(fen, this.channel);

		request$.subscribe({
			next: (tree) => {
				this.remember(fen, tree);
				if (id !== this.requestId) return;
				this._data.set(tree);
				this._status.set('ready');
			},
			error: (failure: unknown) => {
				if (id !== this.requestId) return;
				this._data.set(EMPTY_OPENING_TREE);
				this._error.set(reasonFor(failure));
				this._status.set('error');
			},
		});
	}

	private remember(fen: string, tree: OpeningTree): void {
		if (this.cache.size >= OpeningExplorerStore.CACHE_LIMIT) {
			// Map keeps insertion order: the first key is the oldest.
			const oldest = this.cache.keys().next();
			if (!oldest.done) {
				this.cache.delete(oldest.value);
			}
		}
		this.cache.set(fen, tree);
	}
}

function reasonFor(failure: unknown): string {
	const message = failure instanceof Error ? failure.message.trim() : '';
	return message.length > 0 ? message : 'The game database is not reachable.';
}

function sameScope(a: OpponentScope | null, b: OpponentScope | null): boolean {
	if (a === null || b === null) {
		return a === b;
	}
	return a.fideId === b.fideId && a.color === b.color && a.from === b.from && a.to === b.to;
}
