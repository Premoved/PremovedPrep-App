import { ChangeDetectionStrategy, Component, HostListener, computed, inject, output, signal } from '@angular/core';
import { activeColor } from '../../../../core/chess/fen.util';
import { UciMove, formatScore, parseUciMove, pvToSan } from '../../../../core/engine/uci';
import { EngineStore } from '../../state/engine.store';
import { LineFollowStore } from '../../state/line-follow.store';
import { fitOnScreen } from '../../../../core/browser/menu-placement';

interface RenderedLine {
	readonly multipv: number;
	readonly score: string;
	readonly moves: string;
	/** The same moves one by one (a move number stays with its move). */
	readonly tokens: readonly string[];
	readonly decisive: boolean;
	readonly firstMove: UciMove | null;
	/** The moves shown: the ones Add line writes into the move tree and Follow line steps through. */
	readonly shown: readonly UciMove[];
}

/** An engine line's moves, to write into the move tree. */
export type LineRequest = readonly UciMove[];

interface LineMenu {
	readonly line: RenderedLine;
	readonly x: number;
	readonly y: number;
}

const MENU_FOOTPRINT = { width: 220, height: 84 };

const PV_MOVES = 12;

@Component({
	selector: 'app-engine-lines',
	standalone: true,
	imports: [],
	templateUrl: './engine-lines.component.html',
	styleUrl: './engine-lines.component.scss',
	changeDetection: ChangeDetectionStrategy.OnPush,
})
export class EngineLinesComponent {
	readonly engine = inject(EngineStore);

	readonly moveRequested = output<UciMove>();
	readonly lineRequested = output<LineRequest>();
	readonly follow = inject(LineFollowStore);

	readonly menu = signal<LineMenu | null>(null);

	readonly lines = computed<readonly RenderedLine[]>(() => {
		// The position the engine searched, not wherever the tree happens to be.
		const fen = this.engine.positionFen();
		const turn = activeColor(fen);

		return this.engine.lines().map((line) => ({
			multipv: line.multipv,
			score: formatScore(line, turn),
			moves: pvToSan(fen, line.pv, PV_MOVES).join(' '),
			tokens: pvToSan(fen, line.pv, PV_MOVES),
			decisive: line.mate !== null || Math.abs(line.cp ?? 0) >= 300,
			firstMove: parseUciMove(line.pv[0] ?? ''),
			shown: line.pv
				.slice(0, PV_MOVES)
				.map((uci) => parseUciMove(uci))
				.filter((move): move is UciMove => move !== null),
		}));
	});

	// A click plays the line's first move; Alt+click writes the whole line into the move tree.
	onClick(line: RenderedLine, event: MouseEvent): void {
		if (event.altKey) {
			event.preventDefault();
			this.addLine(line);
			return;
		}
		if (line.firstMove) this.moveRequested.emit(line.firstMove);
	}

	openMenu(line: RenderedLine, event: MouseEvent): void {
		// stopPropagation keeps the document handler below from closing it at once.
		event.preventDefault();
		event.stopPropagation();
		if (line.shown.length === 0) {
			return;
		}
		const at = fitOnScreen(event.clientX, event.clientY, MENU_FOOTPRINT);
		this.menu.set({ line, x: at.x, y: at.y });
	}

	addFromMenu(): void {
		const open = this.menu();
		this.closeMenu();
		if (open) this.addLine(open.line);
	}

	followFromMenu(): void {
		const open = this.menu();
		this.closeMenu();
		if (open) this.follow.start(open.line.multipv, open.line.shown, open.line.tokens);
	}

	@HostListener('document:click')
	@HostListener('document:contextmenu')
	@HostListener('document:keydown.escape')
	@HostListener('window:blur')
	@HostListener('window:resize')
	closeMenu(): void {
		this.menu.set(null);
	}

	private addLine(line: RenderedLine): void {
		if (line.shown.length > 0) this.lineRequested.emit(line.shown);
	}
}
