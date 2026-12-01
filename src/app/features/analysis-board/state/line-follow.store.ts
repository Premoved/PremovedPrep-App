import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { UciMove } from '../../../core/engine/uci';
import { MoveNode } from '../../../core/models/move-node.model';
import { MoveTreeStore } from './move-tree.store';
import { writeLine } from './engine-line';

/**
 * Follow line: an engine line held still on the board, to step through with the arrows (or the board's
 * buttons) from the position it starts at to its last move, without writing it into the game. The engine
 * keeps analysing the game's position. A click anywhere else, or Escape, lets it go.
 */
@Injectable()
export class LineFollowStore {
	private readonly game = inject(MoveTreeStore);

	private readonly _tree = signal<MoveTreeStore | null>(null);
	private readonly _line = signal<number | null>(null);
	private readonly _tokens = signal<readonly string[]>([]);

	// The game's position the line starts from.
	private from: MoveNode | null = null;

	/** The line's own tree, which the board shows while following. */
	readonly tree = this._tree.asReadonly();
	/** Which engine line (its multipv) is followed. */
	readonly line = this._line.asReadonly();
	/** The line's moves as they were when it was taken: the engine's own line moves on meanwhile. */
	readonly tokens = this._tokens.asReadonly();
	readonly isActive = computed(() => this._tree() !== null);
	/** How many of the line's moves the board shows (0: the position it starts from). */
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
		// The game moved on (a move played, another position chosen): the line no longer starts there.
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
		// On the line's first move: Back shows the position it starts from.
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
