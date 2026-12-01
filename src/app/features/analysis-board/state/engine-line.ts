import { Chess } from 'chess.js';
import { DEFAULT_FEN } from '../../../core/chess/fen.util';
import { UciMove } from '../../../core/engine/uci';
import { Color, PieceType, SquareName } from '../../../core/models/chess-enums';
import { MoveTreeStore } from './move-tree.store';

/**
 * Plays a line of moves (an engine line) into a move tree from its current position: as a new variation,
 * or along the moves already there. Stops at the first move that is not legal there. The tree ends on
 * the line's last move.
 */
export function writeLine(tree: MoveTreeStore, moves: readonly UciMove[]): void {
	const game = new Chess(tree.currentNode().fen || DEFAULT_FEN);
	for (const step of moves) {
		let move;
		try {
			move = game.move({ from: step.from, to: step.to, promotion: step.promotion ?? 'q' });
		} catch {
			return;
		}
		tree.addMove({
			from: step.from as SquareName,
			to: step.to as SquareName,
			piece: move.piece.toUpperCase() as PieceType,
			color: move.color === 'w' ? Color.WHITE : Color.BLACK,
			san: move.san,
			fen: game.fen(),
			promotion: move.promotion ? (move.promotion.toUpperCase() as PieceType) : undefined,
		});
	}
}
