'use strict';

const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

const {
	keyOf,
	positionsOf,
	treeOf,
	LABEL_PLAYER,
	LABEL_EVENT,
	LABEL_LAYOUT,
	fold,
	nameKey,
	unpackText,
} = require('./layout');
const { sanTokens, headerTags, movetextOf } = require('./pgn-stream');
const { replay } = require('./replay');

const POSITION_SORTS = {
	STRENGTH: ['g.strength', 'game_strength'],
	WHITE_NAME: ['g.white', 'game_white'],
	WHITE_ELO: ['g.whiteElo', 'game_white_elo'],
	RESULT: ['g.result', 'game_result'],
	BLACK_NAME: ['g.black', 'game_black'],
	BLACK_ELO: ['g.blackElo', 'game_black_elo'],
	DATE: ['g.date', 'game_date'],
	EVENT: ['g.event', 'game_event'],
};

const SEARCH_SORTS = {
	DATE: 'g.playedOn',
	STRENGTH: 'g.strength',
	WHITE_NAME: 'g.white',
	BLACK_NAME: 'g.black',
	WHITE_ELO: 'g.whiteElo',
	BLACK_ELO: 'g.blackElo',
	RESULT: 'g.result',
	EVENT: 'g.event',
	ECO: 'g.eco',
	MOVES: 'g.plyCount',
};

const SUMMARY = `g.id, g.white, g.whiteElo, g.black, g.blackElo, g.result, g.date, g.year, g.event, g.eco`;

const MAX_PAGE = 200;

// A probe that read this many times the position's games gives up for the direct query.
const PROBE_BUDGET = 4;
const PROBE_FLOOR = 20_000;

// The server's cap (AdvancedReportService.MAX_GAMES).
const REPORT_GAMES = 4000;

// The report never walks past ply 60 (advanced-report.ts, MAX_PLY).
const REPORT_PLIES = 60;

const STANDARD_START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

const TREE_PLIES = 40;
const TREE_GAMES = REPORT_GAMES;
// Kept built per database, so going back and forth between players stays instant.
const TREES_KEPT = 4;

/** A read-only connection to a search database, re-read when its schema changes. */
class Reader {
	constructor(index, positions = null) {
		this.db = new DatabaseSync(index, { readOnly: true });
		this.db.exec('PRAGMA cache_size = -65536');
		this.positions = positions !== null;
		this.at = '';
		if (positions !== null && positions !== index) {
			this.db.prepare('ATTACH DATABASE ? AS p').run(positions);
			this.at = 'p.';
		}
		this.db.exec('PRAGMA query_only = 1');
		this.trees = new Map();
		// SQLite's lower() folds ASCII only; the server lowercases every letter.
		this.lower = 'lower';
		if (typeof this.db.function === 'function') {
			this.db.function('unicode_lower', { deterministic: true }, (value) =>
				typeof value === 'string' ? value.toLowerCase() : value,
			);
			this.lower = 'unicode_lower';
		}
		this.version = null;
		this.known = null;
		this.learned = new Map();
		this.learnedAt = null;
	}

	facts() {
		const version = this.db.prepare('PRAGMA schema_version').get().schema_version;
		if (version !== this.version) {
			const names = new Set(
				this.db
					.prepare('SELECT name FROM sqlite_master')
					.all()
					.map((row) => row.name),
			);
			const positionNames = this.at
				? new Set(
						this.db
							.prepare(`SELECT name FROM ${this.at}sqlite_master`)
							.all()
							.map((row) => row.name),
					)
				: names;
			this.known = {
				bucketed: positionNames.has('pos_00'),
				positioned: this.positions && positionNames.has('bucket'),
				indexes: names,
				meta: names.has('label') && names.has('meta'),
				text: names.has('label_text'),
				gameTexts: names.has('gametext'),
				fideIds:
					this.db.prepare(`SELECT 1 AS found FROM pragma_table_info('game') WHERE name = 'whiteFideId'`).get() !==
					undefined,
			};
			this.version = version;
		}
		// Read every time: the name list is filled in one transaction, without a schema change.
		this.known.labels = this.known.meta && this.labelsReady();
		this.known.totalGames = this.db.prepare('SELECT MAX(id) AS top FROM game').get().top ?? 0;
		return this.known;
	}

	/** Name keys this database's games tie to one FIDE id: TWIC's "Caruana,F" carries 2020009. */
	learnedKeys(fideId) {
		const facts = this.facts();
		if (this.learnedAt !== `${this.version} ${facts.totalGames}`) {
			this.learned.clear();
			this.learnedAt = `${this.version} ${facts.totalGames}`;
		}
		let keys = this.learned.get(fideId);
		if (!keys) {
			const used = this.db
				.prepare(
					`SELECT whiteKey AS key FROM game WHERE whiteFideId = ?1 AND whiteKey <> ''
					 UNION
					 SELECT blackKey FROM game WHERE blackFideId = ?1 AND blackKey <> ''`,
				)
				.all(fideId)
				.map((row) => row.key);
			const shared = this.db.prepare(
				`SELECT 1 AS found FROM game WHERE whiteKey = ?1 AND whiteFideId IS NOT NULL AND whiteFideId <> ?2
				 UNION ALL
				 SELECT 1 FROM game WHERE blackKey = ?1 AND blackFideId IS NOT NULL AND blackFideId <> ?2
				 LIMIT 1`,
			);
			keys = used.filter((key) => shared.get(key, fideId) === undefined);
			this.learned.set(fideId, keys);
		}
		return keys;
	}

	labelsReady() {
		const marks = new Map(
			this.db
				.prepare(`SELECT key, value FROM meta WHERE key IN ('labelLayout', 'labelsUpTo')`)
				.all()
				.map((row) => [row.key, row.value]),
		);
		return marks.get('labelLayout') === LABEL_LAYOUT && marks.has('labelsUpTo');
	}

	close() {
		this.db.close();
	}
}

function tablesFor(reader, key) {
	const facts = reader.facts();
	if (!facts.positioned) {
		throw failure('NO_POSITIONS', 'This database has no positions. Add them under Position databases.');
	}
	const at = reader.at;
	return facts.bucketed
		? { positions: `${at}${positionsOf(key[0])}`, tree: `${at}${treeOf(key[0])}`, move: `${at}move` }
		: { positions: `${at}position`, tree: `${at}tree`, move: `${at}move` };
}

function tree(reader, { fen }) {
	const { db } = reader;
	const key = keyOf(fen);
	const tables = tablesFor(reader, key);

	let rows = db
		.prepare(
			`SELECT m.san AS san, m.uci AS uci, t.games AS games,
			        t.whiteWins AS whiteWins, t.draws AS draws, t.blackWins AS blackWins,
			        g.id AS topId, g.white AS topWhite, g.whiteElo AS topWhiteElo,
			        g.black AS topBlack, g.blackElo AS topBlackElo,
			        g.result AS topResult, g.year AS topYear, g.event AS topEvent
			 FROM ${tables.tree} t
			 JOIN ${tables.move} m ON m.id = t.moveId
			 LEFT JOIN game g ON g.id = t.topGameId
			 WHERE t.key = ?
			 ORDER BY t.games DESC, t.whiteWins DESC`,
		)
		.all(key);

	if (rows.length === 0) {
		rows = db
			.prepare(
				`SELECT m.san AS san, m.uci AS uci, 1 AS games,
				        (g.result = '1-0') AS whiteWins, (g.result = '1/2-1/2') AS draws, (g.result = '0-1') AS blackWins,
				        g.id AS topId, g.white AS topWhite, g.whiteElo AS topWhiteElo,
				        g.black AS topBlack, g.blackElo AS topBlackElo,
				        g.result AS topResult, g.year AS topYear, g.event AS topEvent
				 FROM ${tables.positions} p
				 JOIN ${tables.move} m ON m.id = p.moveId
				 JOIN game g ON g.id = p.gameId
				 WHERE p.key = ?`,
			)
			.all(key);
	}

	return summarise(
		fen,
		rows.map((row) => ({
			san: row.san,
			uci: row.uci,
			games: row.games,
			whiteWins: row.whiteWins,
			draws: row.draws,
			blackWins: row.blackWins,
			topGame:
				row.topId === null
					? null
					: {
							id: row.topId,
							white: row.topWhite,
							whiteElo: row.topWhiteElo,
							black: row.topBlack,
							blackElo: row.topBlackElo,
							result: row.topResult,
							year: row.topYear,
							event: row.topEvent,
							engine: false,
						},
		})),
	);
}

// A popular position is read in the sort's index order, so the first page costs a page.
function games(reader, { fen, sort, ascending, page, size }) {
	const { db } = reader;
	const facts = reader.facts();
	const key = keyOf(fen);
	const tables = tablesFor(reader, key);
	const [column, index] = Object.hasOwn(POSITION_SORTS, sort) ? POSITION_SORTS[sort] : POSITION_SORTS.STRENGTH;
	const direction = ascending ? 'ASC' : 'DESC';
	const limit = clamp(size, 1, MAX_PAGE, 100);
	const skip = clamp(page, 0, Number.MAX_SAFE_INTEGER, 0) * limit;
	const wanted = skip + limit + 1;

	let found = null;
	const reached = gamesAt(db, tables, key);
	if (facts.indexes.has(index) && reached > 0 && (wanted * facts.totalGames) / reached < reached) {
		found = probe(db, tables, key, column, index, direction, wanted, Math.max(reached * PROBE_BUDGET, PROBE_FLOOR));
	}

	let rows;
	if (found !== null) {
		const pageIds = found.slice(skip, skip + limit + 1);
		const details = byIds(
			db,
			`SELECT ${SUMMARY} FROM game g WHERE g.id IN`,
			pageIds.map((one) => one.id),
		);
		rows = pageIds.map((one) => ({ ...details.get(one.id), ply: one.ply }));
	} else {
		rows = db
			.prepare(
				`SELECT ${SUMMARY}, p.ply AS ply
				 FROM (SELECT gameId, MIN(ply) AS ply FROM ${tables.positions} WHERE key = ? GROUP BY gameId) p
				 JOIN game g ON g.id = p.gameId
				 ORDER BY ${column} ${direction} NULLS LAST, g.id ${direction}
				 LIMIT ? OFFSET ?`,
			)
			.all(key, limit + 1, skip);
	}

	return { fen, games: rows.slice(0, limit), hasMore: rows.length > limit };
}

function gamesAt(db, tables, key) {
	const counted = db.prepare(`SELECT COALESCE(SUM(games), 0) AS n FROM ${tables.tree} WHERE key = ?`).get(key).n;
	if (counted > 0) {
		return counted;
	}
	return db.prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM ${tables.positions} WHERE key = ? LIMIT 2)`).get(key).n;
}

// Same order as the direct query: sort direction with NULLs last, ties by id.
function probe(db, tables, key, column, index, direction, wanted, budget) {
	const bare = column.slice(2);
	const reachedAt = db.prepare(`SELECT MIN(ply) AS ply FROM ${tables.positions} WHERE key = ? AND gameId = ?`);
	const passes = [
		`SELECT id FROM game INDEXED BY ${index} WHERE ${bare} IS NOT NULL ORDER BY ${bare} ${direction}, id ${direction}`,
		`SELECT id FROM game INDEXED BY ${index} WHERE ${bare} IS NULL ORDER BY id ${direction}`,
	];
	const found = [];
	let read = 0;
	for (const sql of passes) {
		const scan = db.prepare(sql);
		scan.setReturnArrays?.(true);
		const arrays = typeof scan.setReturnArrays === 'function';
		for (const row of scan.iterate()) {
			if (++read > budget) {
				return null;
			}
			const id = arrays ? row[0] : row.id;
			const ply = reachedAt.get(key, id).ply;
			if (ply !== null && ply !== undefined) {
				found.push({ id, ply });
				if (found.length >= wanted) {
					return found;
				}
			}
		}
	}
	return found;
}

function game(reader, { gameId }) {
	const row = reader.db
		.prepare(
			`SELECT g.id, g.white, g.whiteElo, g.black, g.blackElo, g.result, g.date, g.year, g.event, g.site,
			        g.round, g.eco, ${TEXT_COLUMNS}
			 FROM game g JOIN source s ON s.id = g.sourceId ${textJoin(reader.facts())}
			 WHERE g.id = ?`,
		)
		.get(gameId);

	if (!row) {
		return null;
	}

	const handles = new Files();
	try {
		const text = textOf(row, handles);
		const { start, length, file, bytes, body, ...rest } = row;
		return { ...rest, pgn: text.trim() };
	} finally {
		handles.close();
	}
}

const TEXT_COLUMNS = 'g.start, g.length, s.path AS file, s.bytes AS bytes, t.body AS body';

function textJoin(facts) {
	return facts.gameTexts ? 'LEFT JOIN gametext t ON t.id = g.id' : 'LEFT JOIN (SELECT NULL AS id, NULL AS body) t ON 0';
}

function textOf(row, handles) {
	return row.body
		? unpackText(row.body)
		: handles.read(row.file, row.bytes, row.start, row.length).replace(/\r\n/g, '\n');
}

function players(reader, { q, limit = 12 }) {
	const facts = reader.facts();
	const like = fragment(q ?? '');
	const count = Math.max(1, Math.min(Number(limit) || 12, 50));
	if (facts.labels) {
		return reader.db
			.prepare(
				`SELECT name, topElo FROM label
				 WHERE kind = ${LABEL_PLAYER} AND ${labelMatch(facts)}
				 ORDER BY topElo DESC NULLS LAST, name ASC
				 LIMIT ?`,
			)
			.all(like.folded, count);
	}
	return reader.db
		.prepare(
			`SELECT name, MAX(elo) AS topElo FROM (
			        SELECT white AS name, whiteElo AS elo FROM game WHERE lower(white) LIKE ?
			        UNION ALL
			        SELECT black AS name, blackElo AS elo FROM game WHERE lower(black) LIKE ?
			 )
			 GROUP BY name
			 ORDER BY topElo DESC NULLS LAST, name ASC
			 LIMIT ?`,
		)
		.all(like.lower, like.lower, count);
}

// As the server decides (PlayerGameFilter): by FIDE id where the game has one, else by name.
function playerFilter(reader, color, { fideId, nameKeys, spellings }) {
	const facts = reader.facts();
	const colour = color === 'b' ? 'black' : 'white';
	const id = Number.isSafeInteger(fideId) && fideId > 0 ? fideId : null;
	// Without its index every game would be scanned; one still being prepared finds by name.
	const byId = id !== null && facts.fideIds && facts.indexes.has(`game_${colour}_fide`);

	const keys = new Set((Array.isArray(nameKeys) ? nameKeys : []).filter((key) => typeof key === 'string' && key));
	if (byId) {
		for (const key of reader.learnedKeys(id)) {
			keys.add(key);
		}
	}
	const short = [
		...new Set(
			(Array.isArray(spellings) ? spellings : [])
				.filter((spelling) => typeof spelling === 'string' && spelling.trim() && nameKey(spelling) === '')
				.map((spelling) => spelling.trim().toLowerCase()),
		),
	];

	const names = [];
	const args = [];
	if (keys.size > 0) {
		names.push(`g.${colour}Key IN (${[...keys].map(() => '?').join(', ')})`);
		args.push(...keys);
	}
	if (short.length > 0) {
		names.push(`(g.${colour}Key = '' AND ${reader.lower}(g.${colour}) IN (${short.map(() => '?').join(', ')}))`);
		args.push(...short);
	}
	const byName = names.length === 0 ? null : names.length === 1 ? names[0] : `(${names.join(' OR ')})`;

	if (byId) {
		const sql = byName
			? `(g.${colour}FideId = ? OR (g.${colour}FideId IS NULL AND ${byName}))`
			: `g.${colour}FideId = ?`;
		return { sql, args: [id, ...args], any: true };
	}
	return { sql: byName ?? '1 = 0', args, any: byName !== null };
}

function opponent(reader, { fideId, nameKeys, spellings, color, from, to, sort, ascending, page, size }) {
	const player = playerFilter(reader, color, { fideId, nameKeys, spellings });
	const where = [player.sql];
	const args = [...player.args];
	dateBounds(where, args, from, to);
	return searchPage(reader, where, args, sort, ascending, page, size);
}

function opponentGames(reader, { fideId, nameKeys, spellings, color, from, to }) {
	const opponentColor = color === 'b' ? 'b' : 'w';
	const empty = { fideId: 0, opponentColor, gamesRead: 0, truncated: false, games: [] };
	const player = playerFilter(reader, opponentColor, { fideId, nameKeys, spellings });
	if (!player.any) {
		return empty;
	}

	const where = [player.sql];
	const args = [...player.args];
	dateBounds(where, args, from, to);

	// One row past the cap, so truncation is a comparison rather than a second count.
	const rows = reader.db
		.prepare(
			`SELECT g.id, g.white, g.whiteElo, g.black, g.blackElo, g.result, g.year, g.event, ${TEXT_COLUMNS}
			 FROM game g JOIN source s ON s.id = g.sourceId ${textJoin(reader.facts())}
			 WHERE ${where.join(' AND ')}
			 ORDER BY g.playedOn DESC NULLS LAST, g.id DESC
			 LIMIT ?`,
		)
		.all(...args, REPORT_GAMES + 1);

	const kept = rows.slice(0, REPORT_GAMES);
	// Games without a stored text are read in file order: seconds instead of minutes on a disk.
	const order = kept.map((row, at) => at).sort((a, b) => kept[a].start - kept[b].start);
	const texts = new Array(kept.length);
	const handles = new Files();
	try {
		for (const at of order) {
			texts[at] = textOf(kept[at], handles);
		}
	} finally {
		handles.close();
	}

	const games = kept.map((row, at) => ({
		id: row.id,
		white: row.white,
		whiteElo: row.whiteElo,
		black: row.black,
		blackElo: row.blackElo,
		result: row.result,
		year: row.year,
		event: row.event,
		movesSan: mainlineOf(texts[at]),
	}));
	return { ...empty, gamesRead: games.length, truncated: rows.length > REPORT_GAMES, games };
}

// From the player's games, each looked up at the position: thousands of games vs millions.
function opponentTree(reader, { fideId, nameKeys, spellings, color, from, to, fen }) {
	const player = playerFilter(reader, color, { fideId, nameKeys, spellings });
	if (!player.any) {
		return summarise(fen, []);
	}
	const where = [player.sql];
	const args = [...player.args];
	dateBounds(where, args, from, to);
	if (!reader.facts().positioned) {
		return summarise(fen, treeOfGames(reader, where, args).get(keyOf(fen).toString('hex')) ?? []);
	}

	const { db } = reader;
	const key = keyOf(fen);
	const tables = tablesFor(reader, key);
	const rows = db
		.prepare(
			`SELECT g.id AS gameId, g.result AS result, p.ply AS ply, p.moveId AS moveId
			 FROM game g CROSS JOIN ${tables.positions} p ON p.key = ? AND p.gameId = g.id
			 WHERE ${where.join(' AND ')}`,
		)
		.all(key, ...args);

	const first = new Map();
	for (const row of rows) {
		const seen = first.get(row.gameId);
		if (!seen || row.ply < seen.ply) {
			first.set(row.gameId, row);
		}
	}

	const byMove = new Map();
	for (const row of first.values()) {
		let move = byMove.get(row.moveId);
		if (!move) {
			move = { moveId: row.moveId, games: 0, whiteWins: 0, draws: 0, blackWins: 0 };
			byMove.set(row.moveId, move);
		}
		count(move, row.result);
	}

	const names = byIds(db, `SELECT id, san, uci FROM ${tables.move} WHERE id IN`, [...byMove.keys()]);
	const moves = [...byMove.values()]
		.filter((move) => names.has(move.moveId))
		.map((move) => ({ ...move, san: names.get(move.moveId).san, uci: names.get(move.moveId).uci }));
	return summarise(fen, ranked(moves));
}

// Built once per player and kept, so moving through the tree stays instant.
function treeOfGames(reader, where, args) {
	const name = JSON.stringify([where, args, reader.facts().totalGames]);
	let built = reader.trees.get(name);
	if (built) {
		reader.trees.delete(name);
		reader.trees.set(name, built);
		return built;
	}

	const rows = reader.db
		.prepare(
			`SELECT g.id AS id, g.result AS result, t.body AS body
			 FROM game g JOIN gametext t ON t.id = g.id
			 WHERE ${where.join(' AND ')}
			 ORDER BY g.playedOn DESC NULLS LAST, g.id DESC
			 LIMIT ?`,
		)
		.all(...args, TREE_GAMES);

	const byKey = new Map();
	for (const row of rows) {
		const text = unpackText(row.body);
		const seen = new Set();
		replay(sanTokens(movetextOf(text)), headerTags(text).FEN ?? null, TREE_PLIES, (key, san, uci) => {
			const at = key.toString('hex');
			if (seen.has(at)) {
				return;
			}
			seen.add(at);
			let moves = byKey.get(at);
			if (!moves) {
				moves = new Map();
				byKey.set(at, moves);
			}
			let move = moves.get(uci);
			if (!move) {
				move = { san, uci, games: 0, whiteWins: 0, draws: 0, blackWins: 0, moveId: 0 };
				moves.set(uci, move);
			}
			count(move, row.result);
		});
	}

	built = new Map();
	for (const [at, moves] of byKey) {
		built.set(at, ranked([...moves.values()]));
	}
	reader.trees.set(name, built);
	while (reader.trees.size > TREES_KEPT) {
		reader.trees.delete(reader.trees.keys().next().value);
	}
	return built;
}

function count(move, result) {
	move.games++;
	if (result === '1-0') move.whiteWins++;
	else if (result === '1/2-1/2') move.draws++;
	else if (result === '0-1') move.blackWins++;
}

function ranked(moves) {
	return moves
		.sort((a, b) => b.games - a.games || b.whiteWins - a.whiteWins || a.moveId - b.moveId || (a.uci < b.uci ? -1 : 1))
		.map((move) => ({
			san: move.san,
			uci: move.uci,
			games: move.games,
			whiteWins: move.whiteWins,
			draws: move.draws,
			blackWins: move.blackWins,
			topGame: null,
		}));
}

function search(reader, criteria) {
	const facts = reader.facts();
	const where = [];
	const args = [];

	names(facts, where, args, criteria.white, criteria.black, criteria.ignoreColours === true);
	range(where, args, 'g.whiteElo', criteria.whiteEloMin, criteria.whiteEloMax);
	range(where, args, 'g.blackElo', criteria.blackEloMin, criteria.blackEloMax);
	dateBounds(where, args, criteria.from, criteria.to);

	if (text(criteria.event)) {
		const like = fragment(criteria.event);
		if (facts.labels) {
			where.push(`g.event IN (SELECT name FROM label WHERE kind = ${LABEL_EVENT} AND ${labelMatch(facts)})`);
			args.push(like.folded);
		} else {
			where.push('lower(g.event) LIKE ?');
			args.push(like.lower);
		}
	}
	if (text(criteria.eco)) {
		// A prefix range rather than LIKE, so the eco index answers it.
		const prefix = criteria.eco.trim();
		const cases = [...new Set([prefix.toUpperCase(), prefix.toLowerCase()])];
		where.push(`(${cases.map(() => '(g.eco >= ? AND g.eco < ?)').join(' OR ')})`);
		for (const one of cases) {
			args.push(one, after(one));
		}
	}
	if (Array.isArray(criteria.results) && criteria.results.length > 0) {
		where.push(`g.result IN (${criteria.results.map(() => '?').join(', ')})`);
		args.push(...criteria.results);
	}

	return searchPage(reader, where, args, criteria.sort, criteria.ascending, criteria.page, criteria.size);
}

function searchPage(reader, where, args, sort, ascending, page = 0, size = 50) {
	const column = Object.hasOwn(SEARCH_SORTS, sort) ? SEARCH_SORTS[sort] : SEARCH_SORTS.DATE;
	const direction = ascending ? 'ASC' : 'DESC';
	const filter = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
	const limit = clamp(size, 1, MAX_PAGE, 50);
	const at = clamp(page, 0, Number.MAX_SAFE_INTEGER, 0);

	const ids = reader.facts().fideIds ? 'g.whiteFideId, g.blackFideId' : 'NULL AS whiteFideId, NULL AS blackFideId';
	const rows = reader.db
		.prepare(
			`SELECT g.id, g.white, g.whiteElo, g.black, g.blackElo, g.result, g.date, g.year,
			        g.event, g.site, g.round, g.eco, g.plyCount, ${ids}
			 FROM game g
			 ${filter}
			 ORDER BY ${column} ${direction} NULLS LAST, g.id ASC
			 LIMIT ? OFFSET ?`,
		)
		.all(...args, limit + 1, at * limit);

	return {
		games: rows.slice(0, limit).map((row) => ({
			...row,
			whiteFideName: null,
			blackFideName: null,
		})),
		hasMore: rows.length > limit,
		page: at,
	};
}

function labelMatch(facts) {
	return facts.text ? 'id IN (SELECT rowid FROM label_text WHERE fold LIKE ?)' : 'fold LIKE ?';
}

// Folded for the name list (case and diacritics ignored); lowercased for an index without it.
function fragment(typed) {
	const trimmed = typed.trim();
	return { folded: `%${fold(trimmed)}%`, lower: `%${trimmed.toLowerCase()}%` };
}

function names(facts, where, args, white, black, ignoreColours) {
	const one = text(white) ? fragment(white) : null;
	const two = text(black) ? fragment(black) : null;

	const side = (column, pattern) => {
		if (facts.labels) {
			args.push(pattern.folded);
			return `g.${column} IN (SELECT name FROM label WHERE kind = ${LABEL_PLAYER} AND ${labelMatch(facts)})`;
		}
		args.push(pattern.lower);
		return `lower(g.${column}) LIKE ?`;
	};

	if (ignoreColours && one && two) {
		const first = `(${side('white', one)} AND ${side('black', two)})`;
		const second = `(${side('white', two)} AND ${side('black', one)})`;
		where.push(`(${first} OR ${second})`);
		return;
	}
	if (ignoreColours && (one || two)) {
		const only = one ?? two;
		where.push(`(${side('white', only)} OR ${side('black', only)})`);
		return;
	}
	if (one) {
		where.push(side('white', one));
	}
	if (two) {
		where.push(side('black', two));
	}
}

function summarise(fen, moves) {
	let games = 0;
	let whiteWins = 0;
	let draws = 0;
	let blackWins = 0;
	const rows = moves.map((move) => {
		games += move.games;
		whiteWins += move.whiteWins;
		draws += move.draws;
		blackWins += move.blackWins;
		return {
			san: move.san,
			uci: move.uci,
			games: move.games,
			whiteWins: move.whiteWins,
			draws: move.draws,
			blackWins: move.blackWins,
			...shares(move.whiteWins, move.draws, move.blackWins),
			topGame: move.topGame,
		};
	});
	return { fen, games, whiteWins, draws, blackWins, ...shares(whiteWins, draws, blackWins), moves: rows };
}

function shares(whiteWins, draws, blackWins) {
	const decided = whiteWins + draws + blackWins;
	if (decided === 0) {
		return { whitePct: 0, drawPct: 0, blackPct: 0 };
	}
	return {
		whitePct: (whiteWins / decided) * 100,
		drawPct: (draws / decided) * 100,
		blackPct: (blackWins / decided) * 100,
	};
}

// In chunks under SQLite's variable limit.
function byIds(db, select, ids) {
	const out = new Map();
	for (let at = 0; at < ids.length; at += 500) {
		const chunk = ids.slice(at, at + 500);
		for (const row of db.prepare(`${select} (${chunk.map(() => '?').join(', ')})`).all(...chunk)) {
			out.set(row.id, row);
		}
	}
	return out;
}

// Checked against the indexed size: a changed file would give back the wrong bytes.
class Files {
	constructor() {
		this.open = new Map();
	}

	read(file, bytes, start, length) {
		let handle = this.open.get(file);
		if (handle === undefined) {
			try {
				handle = fs.openSync(file, 'r');
			} catch (error) {
				throw failure('NOT_FOUND', unreadable(file, error));
			}
			this.open.set(file, handle);
			if (Number.isFinite(bytes) && fs.fstatSync(handle).size !== bytes) {
				throw failure(
					'FAILED',
					`${file} has changed since it was indexed. Resume the database in Local resources to read it again.`,
				);
			}
		}
		const buffer = Buffer.alloc(length);
		fs.readSync(handle, buffer, 0, length, start);
		return buffer.toString('utf8');
	}

	close() {
		for (const handle of this.open.values()) {
			fs.closeSync(handle);
		}
		this.open.clear();
	}
}

function unreadable(file, error) {
	if (error.code === 'ENOENT') {
		return (
			`${file} is no longer there, and this database was indexed before the moves of its games were kept ` +
			`inside it. Put the file back to open these games, or add the database again from a PGN. ` +
			`The opening tree and the game lists work without it.`
		);
	}
	return `${file} cannot be read (${error.code ?? error.message}).`;
}

// Null for a game set up from another position: the report walks from move one.
function mainlineOf(text) {
	if (text === null) {
		return null;
	}
	const movetext = [];
	for (const line of text.split(/\r?\n/)) {
		const tag = /^\s*\[\s*([A-Za-z0-9_]+)\s+"((?:[^"\\]|\\.)*)"\s*\]\s*$/.exec(line);
		if (tag) {
			if (tag[1] === 'FEN' && tag[2].trim() !== STANDARD_START) {
				return null;
			}
			continue;
		}
		movetext.push(line);
	}
	const moves = sanTokens(movetext.join('\n')).slice(0, REPORT_PLIES);
	return moves.length > 0 ? moves.join(' ') : null;
}

function dateBounds(where, args, from, to) {
	bound(where, args, from, '>=');
	bound(where, args, to, '<=');
}

// "2026.??.??" has a year but no day: the bound applies to whichever column it has.
function bound(where, args, iso, op) {
	const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec((iso ?? '').trim());
	if (!day) {
		return;
	}
	where.push(`(g.playedOn ${op} ? OR (g.playedOn IS NULL AND g.year ${op} ?))`);
	args.push(day[0], Number(day[1]));
}

function range(where, args, column, min, max) {
	if (Number.isFinite(min)) {
		where.push(`${column} >= ?`);
		args.push(min);
	}
	if (Number.isFinite(max)) {
		where.push(`${column} <= ?`);
		args.push(max);
	}
}

function after(prefix) {
	return prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
}

function text(value) {
	return typeof value === 'string' && value.trim().length > 0;
}

function clamp(value, low, high, fallback) {
	const number = Math.floor(Number(value));
	return Number.isFinite(number) ? Math.min(high, Math.max(low, number)) : fallback;
}

function failure(code, message) {
	const error = new Error(message);
	error.code = code;
	return error;
}

const METHODS = { tree, games, game, players, opponent, opponentGames, opponentTree, search };

module.exports = { Reader, METHODS };
