import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { UciMove } from '../../../core/engine/uci';
import { MoveNode } from '../../../core/models/move-node.model';
import { MoveTreeStore } from './move-tree.store';
import { writeLine } from './engine-line';

/** An engine line held still to step through without writing it into the game. */
@Injectable()
export class LineFollowStore {
	private readonly game = inject(MoveTreeStore);

	private readonly _tree = signal<MoveTreeStore | null>(null);
	private readonly _line = signal<number | null>(null);
	private readonly _tokens = signal<readonly string[]>([]);

	private from: MoveNode | null = null;

	readonly tree = this._tree.asReadonly();
	readonly line = this._line.asReadonly();
	/** Copied when taken: the engine's own line keeps moving. */
	readonly tokens = this._tokens.asReadonly();
	readonly isActive = computed(() => this._tree() !== null);
	readonly ply = computed(() => {
		let node: MoveNode | undefined = this._tree()?.currentNode();
		let count = 0;
		while (node && !node.isRoot) {
			count++;
			node = node.parent;
		}
		return count;
	});

	constructor() {
		effect(() => {
			const node = this.game.currentNode();
			untracked(() => {
				if (this.from !== null && node !== this.from) {
					this.stop();
				}
			});
		});
	}

	start(line: number, moves: readonly UciMove[], tokens: readonly string[]): void {
		const from = this.game.currentNode();
		const tree = new MoveTreeStore();
		tree.reset(from.fen);
		writeLine(tree, moves);
		if (tree.root().children.length === 0) {
			return;
		}
		tree.goToRoot();
		tree.goForward();
		this.from = from;
		this._line.set(line);
		this._tokens.set(tokens);
		this._tree.set(tree);
	}

	stop(): void {
		if (this._tree() === null) {
			return;
		}
		this.from = null;
		this._line.set(null);
		this._tokens.set([]);
		this._tree.set(null);
	}
}
