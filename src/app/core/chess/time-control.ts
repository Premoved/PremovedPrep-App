// Time controls as players write them ("90 min + 30 sec") and as PGN stores them ("5400+30").

export type TimeControlCategory = 'Classical' | 'Fast classical' | 'Rapid' | 'Blitz';

export interface TimeControlPreset {
	readonly category: TimeControlCategory;
	readonly name: string;
	readonly pgn: string;
}

/** FIDE's prescribed time controls (current regulations). */
export const FIDE_TIME_CONTROLS: readonly TimeControlPreset[] = [
	{ category: 'Classical', name: '120 min / 40 moves + 30 min, +30 sec from move 41', pgn: '40/7200:1800+30' },
	{ category: 'Classical', name: '90 min / 40 moves + 30 min, +30 sec', pgn: '40/5400+30:1800+30' },
	{ category: 'Classical', name: '90 min + 30 sec', pgn: '5400+30' },
	{ category: 'Fast classical', name: '60 min + 30 sec', pgn: '3600+30' },
	{ category: 'Fast classical', name: '45 min + 30 sec', pgn: '2700+30' },
	{ category: 'Rapid', name: '15 min + 10 sec', pgn: '900+10' },
	{ category: 'Rapid', name: '10 min + 5 sec', pgn: '600+5' },
	{ category: 'Blitz', name: '3 min + 2 sec', pgn: '180+2' },
];

export const TIME_CONTROL_CATEGORIES: readonly TimeControlCategory[] = [
	'Classical',
	'Fast classical',
	'Rapid',
	'Blitz',
];

interface Period {
	readonly moves: number | null;
	readonly seconds: number;
	readonly increment: number;
}

// Anything larger is a typo, not a time control.
const MAX_SECONDS = 24 * 3600;
const MAX_INCREMENT = 3600;
const MAX_MOVES = 500;

/** PGN TimeControl for a player-written one, or null (then kept only as TimeControlName). */
export function parseTimeControl(text: string): string | null {
	const periods = periodsOf(text);
	return periods === null ? null : pgnOf(periods);
}

export function describeTimeControl(pgn: string | null | undefined): string | null {
	const value = pgn?.trim();
	if (!value) {
		return null;
	}
	const preset = FIDE_TIME_CONTROLS.find((one) => one.pgn === value);
	if (preset) {
		return preset.name;
	}
	const periods = pgnPeriods(value);
	return periods === null ? null : nameOf(periods);
}

/** The header shows: the game's own name, else the reading of its TimeControl, else the raw tag. */
export function timeControlLabel(name: string | null | undefined, pgn: string | null | undefined): string | null {
	return name?.trim() || describeTimeControl(pgn) || pgn?.trim() || null;
}

export function pgnForName(name: string): string | null {
	const preset = FIDE_TIME_CONTROLS.find((one) => one.name === name.trim());
	return preset ? preset.pgn : parseTimeControl(name);
}

type Unit = 'min' | 'sec' | 'moves' | null;

interface Term {
	readonly value: number;
	readonly unit: Unit;
	readonly moves: number | null;
	readonly fromMove: number | null;
}

const UNITS: readonly [RegExp, Unit][] = [
	[/^(?:minutes?|mins?|m|')$/, 'min'],
	[/^(?:seconds?|secs?|s|")$/, 'sec'],
	[/^(?:moves?|mv)$/, 'moves'],
];

function unitOf(word: string): Unit | undefined {
	for (const [pattern, unit] of UNITS) {
		if (pattern.test(word)) {
			return unit;
		}
	}
	return undefined;
}

function periodsOf(text: string): Period[] | null {
	const normalized = text.toLowerCase().replace(/[’′]/g, "'").replace(/[″“”]/g, '"').replace(/,/g, ' ').trim();
	if (normalized.length === 0) {
		return null;
	}
	const parts = normalized.split('+').map((part) => part.trim());
	if (parts.some((part) => part.length === 0)) {
		return null;
	}
	const terms: Term[] = [];
	for (const part of parts) {
		const term = termOf(part);
		if (term === null) {
			return null;
		}
		terms.push(term);
	}

	// The last term is the increment when in seconds, or a bare number after the final period.
	let increment = 0;
	let fromMove: number | null = null;
	const last = terms[terms.length - 1];
	const isIncrement =
		terms.length > 1 &&
		last.moves === null &&
		(last.unit === 'sec' || (last.unit === null && terms[terms.length - 2].moves === null));
	if (isIncrement) {
		increment = last.value;
		fromMove = last.fromMove;
		terms.pop();
	}
	if (terms.some((term) => term.fromMove !== null)) {
		return null;
	}

	const periods: Period[] = [];
	let move = 1;
	for (let at = 0; at < terms.length; at++) {
		const term = terms[at];
		if (term.unit === 'moves') {
			return null;
		}
		if (at < terms.length - 1 && term.moves === null) {
			return null;
		}
		const seconds = term.unit === 'sec' ? term.value : term.value * 60;
		const applies = fromMove === null || move >= fromMove;
		periods.push({ moves: term.moves, seconds, increment: applies ? increment : 0 });
		move += term.moves ?? 0;
	}
	if (fromMove !== null && !periods.some((period) => period.increment > 0)) {
		return null;
	}
	if (fromMove !== null && fromMove !== 1 && !startsAPeriod(terms, fromMove)) {
		return null;
	}
	return valid(periods) ? periods : null;
}

// "+30 sec from move 41" is expressible in PGN only when a period begins at move 41.
function startsAPeriod(terms: readonly Term[], fromMove: number): boolean {
	let move = 1;
	for (const term of terms) {
		if (move === fromMove) {
			return true;
		}
		move += term.moves ?? 0;
	}
	return false;
}

function termOf(part: string): Term | null {
	let rest = part;
	let fromMove: number | null = null;
	const from = /\s*from\s+move\s+(\d+)\s*$/.exec(rest);
	if (from) {
		fromMove = Number(from[1]);
		rest = rest.slice(0, from.index).trim();
	}

	const found = /^(\d+(?:\.\d+)?)\s*([a-z'"]+)?(?:\s*\/\s*(\d+)\s*([a-z]+)?)?$/.exec(rest);
	if (!found) {
		return null;
	}
	const value = Number(found[1]);
	const unit = found[2] === undefined ? null : unitOf(found[2]);
	if (unit === undefined) {
		return null;
	}
	let moves: number | null = null;
	if (found[3] !== undefined) {
		if (found[4] !== undefined && unitOf(found[4]) !== 'moves') {
			return null;
		}
		if (unit === 'moves' || unit === 'sec') {
			return null;
		}
		moves = Number(found[3]);
		// "40/90" (moves first) is not guessed: kept as written.
		if (unit === null && found[4] === undefined && moves >= 60 && moves > value) {
			return null;
		}
	}
	if (!Number.isFinite(value) || (unit !== 'min' && unit !== null && !Number.isInteger(value))) {
		return null;
	}
	return { value, unit, moves, fromMove };
}

function valid(periods: readonly Period[]): boolean {
	return (
		periods.length > 0 &&
		periods.every(
			(period) =>
				Number.isInteger(period.seconds) &&
				period.seconds > 0 &&
				period.seconds <= MAX_SECONDS &&
				Number.isInteger(period.increment) &&
				period.increment >= 0 &&
				period.increment <= MAX_INCREMENT &&
				(period.moves === null || (Number.isInteger(period.moves) && period.moves > 0 && period.moves <= MAX_MOVES)),
		)
	);
}

function pgnOf(periods: readonly Period[]): string {
	if (periods.length === 1 && periods[0].moves === null) {
		return `${periods[0].seconds}+${periods[0].increment}`;
	}
	return periods
		.map(
			(period) =>
				`${period.moves === null ? '' : `${period.moves}/`}${period.seconds}${period.increment > 0 ? `+${period.increment}` : ''}`,
		)
		.join(':');
}

function pgnPeriods(pgn: string): Period[] | null {
	const periods: Period[] = [];
	for (const field of pgn.split(':')) {
		const found = /^(?:(\d+)\/)?(\d+)(?:\+(\d+))?$/.exec(field.trim());
		if (!found) {
			return null;
		}
		periods.push({
			moves: found[1] === undefined ? null : Number(found[1]),
			seconds: Number(found[2]),
			increment: found[3] === undefined ? 0 : Number(found[3]),
		});
	}
	return valid(periods) ? periods : null;
}

function nameOf(periods: readonly Period[]): string {
	const time = (seconds: number): string => (seconds % 60 === 0 ? `${seconds / 60} min` : `${seconds} sec`);
	const parts = periods.map(
		(period) => `${time(period.seconds)}${period.moves === null ? '' : ` / ${period.moves} moves`}`,
	);
	const base = parts.join(' + ');

	const increments = periods.map((period) => period.increment);
	if (increments.every((increment) => increment === 0)) {
		return base;
	}
	const first = increments.findIndex((increment) => increment > 0);
	const increment = increments[first];
	const same = increments.slice(first).every((one) => one === increment);
	if (!same) {
		return periods
			.map(
				(period) =>
					`${time(period.seconds)}${period.moves === null ? '' : ` / ${period.moves} moves`}${period.increment > 0 ? ` +${period.increment} sec` : ''}`,
			)
			.join(' + ');
	}
	const single = periods.length === 1;
	if (first === 0) {
		return single ? `${base} + ${increment} sec` : `${base}, +${increment} sec`;
	}
	const fromMove = 1 + periods.slice(0, first).reduce((sum, period) => sum + (period.moves ?? 0), 0);
	return `${base}, +${increment} sec from move ${fromMove}`;
}
