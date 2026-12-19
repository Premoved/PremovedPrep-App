'use strict';

const os = require('node:os');
const path = require('node:path');
const { parentPort, workerData, Worker } = require('node:worker_threads');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

const { readGames, headerTags } = require('./pgn-stream');
const { countTree } = require('./tree-count');
const { unpacked } = require('./asar');
const {
	BUCKETS,
	heapOf,
	positionsOf,
	treeOf,
	keyOf,
	GAME_INDEXES,
	LABEL_PLAYER,
	LABEL_EVENT,
	LABEL_SCHEMA,
	LABEL_TEXT,
	LABEL_LAYOUT,
	META_SCHEMA,
	fold,
	nameKey,
	fideIdOf,
	TEXT_SCHEMA,
	packText,
	unpackText,
} = require('./layout');

const PROGRESS_EVERY = 2_000;

const BATCH = 500;

const CORES = os.availableParallelism?.() ?? os.cpus().length;
const REPLAYERS = Math.max(1, Math.min(16, CORES > 2 ? CORES - 1 : CORES));

const COUNTERS = Number(process.env.INDEX_COUNTERS ?? Math.max(0, Math.min(6, CORES - 2)));

const TREE_ROWS = 32;

const LAYOUT = 4;

const TEXTS_COMPLETE = 1;
const TEXT_STEPS = 10;

const FIDE_IDS_COMPLETE = 1;
const FIDE_STEPS = 5;

// Below this much new PGN the indexes take the inserts; above it, rebuilding them is faster.
const KEEP_INDEXES_BELOW = 256 * 1024 * 1024;

const SCHEMA = `
/** Source files in the order added: a database can grow by weekly PGNs. */
CREATE TABLE source (
	id INTEGER PRIMARY KEY,
	path TEXT NOT NULL,
	bytes INTEGER NOT NULL,
	/** Bytes indexed per file, committed with their games: this makes an index resumable. */
	readTo INTEGER NOT NULL DEFAULT 0,
	done INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE game (
	id INTEGER PRIMARY KEY,
	sourceId INTEGER NOT NULL,
	white TEXT NOT NULL,
	whiteElo INTEGER,
	black TEXT NOT NULL,
	blackElo INTEGER,
	result TEXT NOT NULL,
	date TEXT,
	year INTEGER,
	playedOn TEXT,
	event TEXT,
	site TEXT,
	round TEXT,
	eco TEXT,
	strength INTEGER,
	plyCount INTEGER NOT NULL,
	/** Folded, order-independent names, computed exactly as the server does. */
	whiteKey TEXT NOT NULL,
	blackKey TEXT NOT NULL,
	start INTEGER NOT NULL,
	length INTEGER NOT NULL,
	/** From WhiteFideId/BlackFideId: found by id first, by name only without one. */
	whiteFideId INTEGER,
	blackFideId INTEGER
);

`;

const POSITIONS_SCHEMA = `
/** Distinct (SAN, UCI) pairs: SAN depends on the position, so the pair is the unit. */
CREATE TABLE IF NOT EXISTS move (
	id INTEGER PRIMARY KEY,
	san TEXT NOT NULL,
	uci TEXT NOT NULL
);

/** Positions per bucket, so the total is a sum, not a scan. */
CREATE TABLE IF NOT EXISTS bucket (
	id INTEGER PRIMARY KEY,
	positions INTEGER NOT NULL
);
`;

const heapTable = (bucket) =>
	`CREATE TABLE IF NOT EXISTS ${heapOf(bucket)} (key BLOB NOT NULL, gameId INTEGER NOT NULL, ply INTEGER NOT NULL, moveId INTEGER NOT NULL)`;

const positionTable = (name) =>
	`CREATE TABLE ${name} (key BLOB NOT NULL, gameId INTEGER NOT NULL, ply INTEGER NOT NULL, moveId INTEGER NOT NULL,
	 PRIMARY KEY (key, gameId, ply)) WITHOUT ROWID`;

const treeTable = (name) =>
	`CREATE TABLE ${name} (key BLOB NOT NULL, moveId INTEGER NOT NULL, games INTEGER NOT NULL,
	 whiteWins INTEGER NOT NULL, draws INTEGER NOT NULL, blackWins INTEGER NOT NULL, topGameId INTEGER,
	 PRIMARY KEY (key, moveId)) WITHOUT ROWID`;

function log(text) {
	parentPort?.postMessage({ type: 'log', text });
	if (!parentPort && process.env.INDEX_DEBUG) console.log(text);
}

function report(stage, done, total) {
	parentPort?.postMessage({ type: 'progress', stage, done, total });
}

async function build(data) {
	if (data.prepareOnly) {
		return prepare(data.index);
	}
	if (data.mode === 'positions') {
		return buildPositions(data);
	}
	if (data.mode === 'strip') {
		return strip(data.index);
	}
	return buildGames(data);
}

async function buildGames({ sources, index, restart = false }) {
	if (restart) {
		log('worker: index deleted, reading every file again');
		removeFiles(index);
	}

	const db = new DatabaseSync(index);
	const fresh = db.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get().n === 0;

	if (fresh) {
		db.exec('PRAGMA page_size = 16384');
	}
	tune(db);

	if (fresh) {
		log('worker: new, empty index');
		db.exec(SCHEMA);
		db.exec(`PRAGMA user_version = ${LAYOUT}`);
	}
	db.exec(TEXT_SCHEMA);
	db.exec(META_SCHEMA);
	if (fresh) {
		db.exec(`INSERT OR REPLACE INTO meta (key, value) VALUES ('gameTexts', ${TEXTS_COMPLETE})`);
		db.exec(`INSERT OR REPLACE INTO meta (key, value) VALUES ('fideIds', ${FIDE_IDS_COMPLETE})`);
	} else {
		addFideColumns(db);
	}

	try {
		if (hasTable(db, 'position')) {
			log('worker: an old position table dropped; add positions again if they are wanted');
			db.exec('DROP TABLE position');
			db.exec('DROP TABLE IF EXISTS tree');
			db.exec('DROP TABLE IF EXISTS migration');
		}

		const addSource = db.prepare('INSERT INTO source (id, path, bytes, readTo, done) VALUES (?, ?, ?, 0, 0)');
		const markSource = db.prepare('UPDATE source SET readTo = ?, done = ? WHERE id = ?');
		const resetSource = db.prepare('UPDATE source SET path = ?, bytes = ?, readTo = 0, done = 0 WHERE id = ?');

		const known = new Map();
		if (!fresh) {
			for (const row of db.prepare('SELECT id, path, bytes, readTo, done FROM source').all()) {
				known.set(row.id, row);
			}
		}

		const pending = [];
		const replaced = [];
		for (let at = 0; at < sources.length; at++) {
			const id = at + 1;
			const source = sources[at];
			const row = known.get(id);

			if (!row) {
				addSource.run(id, source.path, source.bytes);
				pending.push({ id, path: source.path, bytes: source.bytes, readTo: 0 });
				continue;
			}
			// A different size is not the same file: re-read from the start.
			if (row.path !== source.path || row.bytes !== source.bytes) {
				log(
					`worker: file ${id} is not the one indexed (${row.bytes} bytes then, ${source.bytes} now) - reading it again`,
				);
				replaced.push(id);
				resetSource.run(source.path, source.bytes, id);
				pending.push({ id, path: source.path, bytes: source.bytes, readTo: 0 });
				continue;
			}
			if (row.done) {
				continue;
			}
			pending.push({ id, path: source.path, bytes: source.bytes, readTo: row.readTo });
		}

		for (const id of replaced) {
			forgetSource(db, id);
		}

		if (pending.length > 0) {
			const incoming = pending.reduce((sum, source) => sum + source.bytes - source.readTo, 0);
			const indexed = [...known.values()].reduce((sum, row) => sum + (row.done ? row.bytes : row.readTo), 0);
			if (incoming > KEEP_INDEXES_BELOW && incoming > indexed / 4) {
				for (const [name] of GAME_INDEXES) {
					db.exec(`DROP INDEX IF EXISTS ${name}`);
				}
			}
		}
		for (const source of pending) {
			log(`worker: file ${source.id} from byte ${source.readTo} of ${source.bytes}, ${REPLAYERS} workers`);
		}

		if (pending.length > 0) {
			await read(db, pending, markSource);
		}

		const indexes = GAME_INDEXES.filter(([name]) => !hasIndex(db, name));
		const fide = metaOf(db, 'gameTexts') === TEXTS_COMPLETE && metaOf(db, 'fideIds') !== FIDE_IDS_COMPLETE;
		const steps = indexes.length * 8 + (fide ? FIDE_STEPS : 0) + 3;
		let done = 0;
		report('preparing', done, steps);
		for (const [name, on] of indexes) {
			db.exec(`CREATE INDEX IF NOT EXISTS ${name} ON ${on}`);
			done += 8;
			report('preparing', done, steps);
		}
		labels(db, replaced.length > 0);
		done += 2;
		report('preparing', done, steps);
		if (fide) {
			const before = done;
			fideIds(db, (share) => report('preparing', before + Math.floor(share * FIDE_STEPS), steps));
			done += FIDE_STEPS;
		}
		analyze(db);
		report('preparing', steps, steps);

		db.exec('PRAGMA optimize');
		db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
		const games = db.prepare('SELECT COUNT(*) AS n FROM game').get().n;
		const top = db.prepare('SELECT MAX(id) AS top FROM game').get().top ?? 0;
		db.close();
		return { games, top, replaced: replaced.length, indexedSources: sources.length };
	} catch (error) {
		closeAfter(db);
		throw error;
	}
}

async function buildPositions({ index, games, maxPly, restart = false }) {
	const combined = samePath(index, games);
	if (restart && !combined) {
		log('worker: positions file deleted, reading every game again');
		removeFiles(index);
	}

	const db = new DatabaseSync(index);
	const fresh = db.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get().n === 0;
	if (fresh) {
		db.exec('PRAGMA page_size = 16384');
	}
	tune(db);
	try {
		if (!combined) {
			db.prepare('ATTACH DATABASE ? AS g').run(games);
		}
		const from = combined ? '' : 'g.';
		if (fresh) {
			log('worker: new, empty positions file');
			db.exec(`PRAGMA user_version = ${LAYOUT}`);
		}
		db.exec(POSITIONS_SCHEMA);
		db.exec(META_SCHEMA);
		const setMeta = db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)');
		if (fresh) {
			setMeta.run('maxPly', maxPly);
		}

		const first = metaOf(db, 'gamesUpTo') ?? 0;
		const top = db.prepare(`SELECT MAX(id) AS top FROM ${from}game`).get().top ?? 0;
		if (top > first) {
			log(`worker: positions of games ${first + 1} to ${top}, ${REPLAYERS} replay workers`);
			for (let bucket = 0; bucket < BUCKETS; bucket++) {
				db.exec(heapTable(bucket));
			}
			await replayGames(db, from, first, top, maxPly, setMeta);
		}

		await count(db, new Budget(), index, from);
		db.exec('PRAGMA optimize');
		db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
		const positions = db.prepare('SELECT COALESCE(SUM(positions), 0) AS n FROM bucket').get().n;
		const upTo = metaOf(db, 'gamesUpTo') ?? top;
		db.close();
		return { positions, upTo };
	} catch (error) {
		closeAfter(db);
		throw error;
	}
}

function strip(index) {
	const db = new DatabaseSync(index);
	try {
		tune(db);
		report('compacting', 0, 2);
		const tables = db
			.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB '*_[0-9a-f][0-9a-f]*'`)
			.all()
			.map((row) => row.name)
			.filter((name) => /^(pos|posh|tree)_[0-9a-f]{2}(_next)?$/.test(name));
		db.exec('BEGIN');
		for (const name of [...tables, 'move', 'bucket', 'position', 'tree', 'migration']) {
			db.exec(`DROP TABLE IF EXISTS ${name}`);
		}
		db.exec(`DELETE FROM meta WHERE key IN ('gamesUpTo', 'maxPly')`);
		db.exec('COMMIT');
		db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
		report('compacting', 1, 2);
		log(`worker: ${tables.length} position tables taken out`);

		const pageSize = db.prepare('PRAGMA page_size').get().page_size;
		const used =
			(db.prepare('PRAGMA page_count').get().page_count - db.prepare('PRAGMA freelist_count').get().freelist_count) *
			pageSize;
		let free = Infinity;
		try {
			const disk = fs.statfsSync(path.dirname(index));
			free = disk.bavail * disk.bsize;
		} catch {
			// Unknown: try.
		}
		let compacted = false;
		// VACUUM writes a whole new copy before it replaces the file.
		if (free > used * 1.2 + 200e6) {
			const started = Date.now();
			db.exec('VACUUM');
			db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
			compacted = true;
			log(`worker: compacted to ${(used / 1e9).toFixed(2)} GB in ${minutes(started)} min`);
		} else {
			log(`worker: not compacted, the disk has too little room (${(free / 1e9).toFixed(1)} GB free)`);
		}
		report('compacting', 2, 2);
		db.close();
		return { compacted };
	} catch (error) {
		closeAfter(db);
		throw error;
	}
}

function tune(db) {
	// WAL, not off: an interrupted transaction must corrupt nothing, so a run can resume.
	db.exec('PRAGMA journal_mode = WAL');
	db.exec('PRAGMA synchronous = NORMAL');
	db.exec('PRAGMA cache_size = -131072');
	db.exec('PRAGMA temp_store = FILE');
	db.exec(`PRAGMA threads = ${Math.min(8, CORES)}`);
}

function closeAfter(db) {
	// A failed COMMIT (disk full) ends the transaction; ROLLBACK would then hide this error.
	try {
		if (db.isTransaction) db.exec('ROLLBACK');
	} catch {
		// Nothing to roll back.
	}
	try {
		db.close();
	} catch {
		// Already closed.
	}
}

function removeFiles(index) {
	for (const suffix of ['', '-wal', '-shm']) {
		fs.rmSync(`${index}${suffix}`, { force: true });
	}
}

function samePath(a, b) {
	const one = path.resolve(a ?? '');
	const two = path.resolve(b ?? '');
	return process.platform === 'win32' ? one.toLowerCase() === two.toLowerCase() : one === two;
}

async function read(db, pending, markSource) {
	const addGame = db.prepare(
		`INSERT INTO game (id, sourceId, white, whiteElo, black, blackElo, result, date, year, playedOn, event, site,
		                   round, eco, strength, plyCount, whiteKey, blackKey, start, length, whiteFideId, blackFideId)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	);
	const addText = db.prepare('INSERT OR REPLACE INTO gametext (id, body) VALUES (?, ?)');

	let games = db.prepare('SELECT MAX(id) AS top FROM game').get().top ?? 0;
	let since = 0;

	const total = pending.reduce((sum, source) => sum + source.bytes, 0);
	let ahead = pending.reduce((sum, source) => sum + source.readTo, 0);

	const pool = new ReplayPool(REPLAYERS, 0);
	const queued = [];
	const limit = REPLAYERS * 2;

	const write = (source, base, batch, replayed) => {
		const { plies, texts, textEnds } = replayed;

		for (let at = 0; at < batch.length; at++) {
			const game = batch[at];
			const tags = game.tags;
			games++;

			const whiteElo = number(tags.WhiteElo);
			const blackElo = number(tags.BlackElo);
			const white = tags.White ?? '?';
			const black = tags.Black ?? '?';

			addGame.run(
				games,
				source.id,
				white,
				whiteElo,
				black,
				blackElo,
				tags.Result ?? '*',
				tags.Date ?? null,
				year(tags.Date),
				playedOn(tags.Date),
				tags.Event ?? null,
				tags.Site ?? null,
				tags.Round ?? null,
				tags.ECO ?? null,
				strength(whiteElo, blackElo),
				plies[at],
				nameKey(white),
				nameKey(black),
				game.offset,
				game.length,
				fideIdOf(tags.WhiteFideId),
				fideIdOf(tags.BlackFideId),
			);
			addText.run(games, texts.subarray(at === 0 ? 0 : textEnds[at - 1], textEnds[at]));

			if (++since % PROGRESS_EVERY === 0) {
				// The offset and the games it accounts for are committed together, or not at all.
				const mark = game.offset + game.length;
				markSource.run(mark, 0, source.id);
				db.exec('COMMIT');
				db.exec('BEGIN');
				report('reading', base + mark, total);
			}
		}
	};

	const send = (source, base, batch) => {
		const replayed = pool.replay(
			batch.map((game) => ({ moves: game.moves, fen: game.tags.FEN ?? null, text: game.text })),
			{ positions: false, pack: true },
		);
		replayed.catch(() => {
			// Failures are handled where the result is awaited.
		});
		queued.push({ source, base, batch, replayed });
	};

	// Batches run concurrently but are written in read order, so ids and offsets reproduce.
	const writeOldest = async () => {
		const { source, base, batch, replayed } = queued.shift();
		write(source, base, batch, await replayed);
	};

	const started = Date.now();
	db.exec('BEGIN');
	try {
		for (const source of pending) {
			const base = ahead - source.readTo;
			let batch = [];

			for await (const game of readGames(source.path, source.readTo)) {
				batch.push(game);
				if (batch.length === BATCH) {
					send(source, base, batch);
					batch = [];
					while (queued.length >= limit) {
						await writeOldest();
					}
				}
			}
			if (batch.length > 0) {
				send(source, base, batch);
			}
			while (queued.length > 0) {
				await writeOldest();
			}

			markSource.run(source.bytes, 1, source.id);
			db.exec('COMMIT');
			db.exec('BEGIN');
			ahead = base + source.bytes;
			report('reading', ahead, total);
		}
		db.exec('COMMIT');
	} finally {
		pool.close();
	}
	report('reading', total, total);
	db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
	log(`worker: reading took ${minutes(started)} min`);
}

// Progress is committed with the positions it accounts for, so a cut-short run resumes.
async function replayGames(db, from, first, top, maxPly, setMeta) {
	const addMove = db.prepare('INSERT INTO move (id, san, uci) VALUES (?, ?, ?)');
	const heaps = new Appender(db);
	// Texts alone, in their own order: joined to game, SQLite re-sorted every batch on huge bases.
	const chunk = db.prepare(`SELECT id, body FROM ${from}gametext WHERE id > ? AND id <= ? ORDER BY id LIMIT ${BATCH}`);

	const moves = new Map();
	for (const row of db.prepare('SELECT id, san, uci FROM move').all()) {
		moves.set(`${row.san} ${row.uci}`, row.id);
	}
	let nextMoveId = (db.prepare('SELECT MAX(id) AS top FROM move').get().top ?? 0) + 1;
	const moveId = (san, uci) => {
		const pair = `${san} ${uci}`;
		const seen = moves.get(pair);
		if (seen !== undefined) return seen;
		const id = nextMoveId++;
		moves.set(pair, id);
		addMove.run(id, san, uci);
		return id;
	};

	const pool = new ReplayPool(REPLAYERS, maxPly);
	const queued = [];
	const limit = REPLAYERS * 2;
	let since = 0;
	let last = first;

	const write = (ids, replayed) => {
		const { counts, keys, sans, ucis } = replayed;
		let position = 0;
		for (let at = 0; at < ids.length; at++) {
			for (let ply = 0; ply < counts[at]; ply++, position++) {
				const offset = position * 12;
				heaps.add(keys.subarray(offset, offset + 12), ids[at], ply, moveId(sans[position], ucis[position]));
			}
			last = ids[at];
			if (++since % PROGRESS_EVERY === 0) {
				heaps.flush();
				setMeta.run('gamesUpTo', last);
				db.exec('COMMIT');
				db.exec('BEGIN');
				report('reading', last - first, top - first);
			}
		}
	};

	const started = Date.now();
	db.exec('BEGIN');
	try {
		for (let after = first; after < top;) {
			const rows = chunk.all(after, top);
			if (rows.length === 0) {
				break;
			}
			after = rows[rows.length - 1].id;
			const replayed = pool.replay(
				rows.map((row) => ({ body: row.body })),
				{ positions: true, pack: false },
			);
			replayed.catch(() => {
				// Failures are handled where the result is awaited.
			});
			queued.push({ ids: rows.map((row) => row.id), replayed });
			while (queued.length >= limit) {
				const oldest = queued.shift();
				write(oldest.ids, await oldest.replayed);
			}
		}
		while (queued.length > 0) {
			const oldest = queued.shift();
			write(oldest.ids, await oldest.replayed);
		}
		heaps.flush();
		setMeta.run('gamesUpTo', top);
		db.exec('COMMIT');
	} finally {
		pool.close();
	}
	report('reading', top - first, top - first);
	db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
	log(`worker: replaying ${top - first} games took ${minutes(started)} min`);
}

async function count(db, budget, index, from = '') {
	const waiting = [];
	let unchanged = 0;
	for (let bucket = 0; bucket < BUCKETS; bucket++) {
		if (!hasTable(db, heapOf(bucket))) {
			continue;
		}
		if (untouched(db, bucket)) {
			db.exec(`DROP TABLE ${heapOf(bucket)}`);
			unchanged++;
			continue;
		}
		waiting.push(bucket);
	}
	if (unchanged > 0) {
		log(`worker: ${unchanged} of ${BUCKETS} buckets gained no positions and keep their counts`);
	}
	budget.plan('buckets', BUCKETS * 4);
	budget.phase('buckets', (BUCKETS - waiting.length) * 4);
	budget.report();

	if (waiting.length > 0) {
		const started = Date.now();
		if (BUCKETS - waiting.length > 0) {
			log(`worker: ${BUCKETS - waiting.length} of ${BUCKETS} buckets already counted`);
		}
		const facts = gameFacts(db, from);
		log(`worker: results and ratings of ${facts.result.length - 1} games loaded in ${minutes(started)} min`);

		const counters = new CountPool(COUNTERS, index, facts);
		let units = (BUCKETS - waiting.length) * 4;
		const progress = (step) => {
			units += step;
			budget.phase('buckets', units);
		};

		try {
			const inFlight = [];
			let next = 0;
			let finished = 0;
			while (next < waiting.length || inFlight.length > 0) {
				while (next < waiting.length && inFlight.length <= counters.size) {
					const bucket = waiting[next++];
					sortBucket(db, bucket);
					progress(3);
					inFlight.push({ bucket, tree: counters.count(bucket, `${positionsOf(bucket)}_next`) });
				}
				const { bucket, tree } = inFlight.shift();
				finishBucket(db, bucket, await tree);
				progress(1);
				if (++finished % 4 === 0) {
					db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
				}
				if (finished % 16 === 0 || finished === waiting.length) {
					const perBucket = (Date.now() - started) / finished;
					const left = Math.round((perBucket * (waiting.length - finished)) / 60000);
					log(`worker: counted ${BUCKETS - waiting.length + finished} of ${BUCKETS} buckets, about ${left} min left`);
				}
			}
		} finally {
			counters.close();
		}
		db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
		log(`worker: counting ${waiting.length} buckets took ${minutes(started)} min (${counters.size} count workers)`);
	}

	budget.finish();
}

function untouched(db, bucket) {
	const table = positionsOf(bucket);
	if (!hasTable(db, table) || !hasTable(db, treeOf(bucket)) || hasTable(db, `${table}_next`)) {
		return false;
	}
	return db.prepare(`SELECT 1 AS found FROM ${heapOf(bucket)} LIMIT 1`).get() === undefined;
}

function sortBucket(db, bucket) {
	const heap = heapOf(bucket);
	const table = positionsOf(bucket);
	const next = `${table}_next`;
	if (hasTable(db, next)) {
		return;
	}
	const hadTable = hasTable(db, table);

	db.exec('BEGIN');
	db.exec(positionTable(next));
	const positions = db
		.prepare(
			`INSERT INTO ${next} (key, gameId, ply, moveId)
			 SELECT key, gameId, ply, moveId FROM ${heap}
			 ${hadTable ? `UNION ALL SELECT key, gameId, ply, moveId FROM ${table}` : ''}
			 ORDER BY key, gameId, ply`,
		)
		.run().changes;
	db.prepare('INSERT OR REPLACE INTO bucket (id, positions) VALUES (?, ?)').run(bucket, Number(positions));
	db.exec('COMMIT');
}

function finishBucket(db, bucket, tree) {
	const heap = heapOf(bucket);
	const table = positionsOf(bucket);
	const name = treeOf(bucket);
	const columns = '(key, moveId, games, whiteWins, draws, blackWins, topGameId)';

	db.exec('BEGIN');
	db.exec(`DROP TABLE IF EXISTS ${name}`);
	db.exec(treeTable(name));

	const many = Array(TREE_ROWS).fill('(?, ?, ?, ?, ?, ?, ?)').join(', ');
	const addMany = db.prepare(`INSERT INTO ${name} ${columns} VALUES ${many}`);
	const addOne = db.prepare(`INSERT INTO ${name} ${columns} VALUES (?, ?, ?, ?, ?, ?, ?)`);
	const { size, keys, moves, games, whiteWins, draws, blackWins, topGameId } = tree;
	const row = (at) => [
		keys.subarray(at * 12, at * 12 + 12),
		moves[at],
		games[at],
		whiteWins[at],
		draws[at],
		blackWins[at],
		topGameId[at],
	];
	let at = 0;
	const values = [];
	for (; at + TREE_ROWS <= size; at += TREE_ROWS) {
		values.length = 0;
		for (let one = at; one < at + TREE_ROWS; one++) {
			values.push(...row(one));
		}
		addMany.run(...values);
	}
	for (; at < size; at++) {
		addOne.run(...row(at));
	}

	if (hasTable(db, table)) {
		db.exec(`DROP TABLE ${table}`);
	}
	db.exec(`DROP TABLE ${heap}`);
	db.exec(`ALTER TABLE ${table}_next RENAME TO ${table}`);
	db.exec('COMMIT');
}

class CountPool {
	constructor(size, index, facts) {
		this.facts = facts;
		this.workers = [];
		this.idle = [];
		this.waiting = [];
		this.tasks = new Map();
		this.failure = null;
		this.closed = false;
		this.db = null;

		for (let at = 0; at < size; at++) {
			const worker = new Worker(unpacked(path.join(__dirname, 'count-worker.js')), {
				workerData: { index, result: facts.result.buffer, rank: facts.rank.buffer },
			});
			worker.on('message', (message) => this.settle(worker, message));
			worker.on('error', (error) => this.fail(error));
			worker.on('exit', (code) => {
				if (!this.closed) this.fail(new Error(`A count worker stopped unexpectedly (exit code ${code}).`));
			});
			this.workers.push(worker);
			this.idle.push(worker);
		}
		this.size = Math.max(1, this.workers.length);
		this.index = index;
	}

	count(bucket, table) {
		if (this.workers.length === 0) {
			// No worker threads under this fallback (used by tests): count synchronously instead.
			this.db ??= new DatabaseSync(this.index, { readOnly: true });
			return Promise.resolve(countTree(this.db, table, this.facts.result, this.facts.rank));
		}
		return new Promise((resolve, reject) => {
			if (this.failure) {
				reject(this.failure);
				return;
			}
			this.waiting.push({ bucket, table, resolve, reject });
			this.next();
		});
	}

	next() {
		while (this.idle.length > 0 && this.waiting.length > 0) {
			const worker = this.idle.pop();
			const task = this.waiting.shift();
			this.tasks.set(worker, task);
			worker.postMessage({ bucket: task.bucket, table: task.table });
		}
	}

	settle(worker, message) {
		const task = this.tasks.get(worker);
		this.tasks.delete(worker);
		this.idle.push(worker);
		if (message.error) {
			task?.reject(new Error(message.error));
		} else {
			task?.resolve(message.tree);
		}
		this.next();
	}

	fail(error) {
		if (this.failure) return;
		this.failure = error;
		for (const task of this.tasks.values()) {
			task.reject(error);
		}
		this.tasks.clear();
		for (const task of this.waiting.splice(0)) {
			task.reject(error);
		}
	}

	close() {
		this.closed = true;
		for (const worker of this.workers) {
			void worker.terminate();
		}
		this.db?.close();
	}
}

// result: 1/2/3 white/draw/black, 0 otherwise; rank packs strength (high) and year (low 12 bits).
function gameFacts(db, from = '') {
	const top = db.prepare(`SELECT MAX(id) AS top FROM ${from}game`).get().top ?? 0;
	const result = new Uint8Array(new SharedArrayBuffer(top + 1));
	const rank = new Int32Array(new SharedArrayBuffer((top + 1) * 4));
	const rows = db.prepare(`SELECT id, result, strength, year FROM ${from}game`);
	const asArrays = typeof rows.setReturnArrays === 'function';
	if (asArrays) {
		rows.setReturnArrays(true);
	}
	for (const row of rows.iterate()) {
		const id = asArrays ? row[0] : row.id;
		const outcome = asArrays ? row[1] : row.result;
		const rated = asArrays ? row[2] : row.strength;
		const played = asArrays ? row[3] : row.year;
		result[id] = outcome === '1-0' ? 1 : outcome === '1/2-1/2' ? 2 : outcome === '0-1' ? 3 : 0;
		const s = rated === null ? 0 : Math.max(0, Math.min(rated + 1, 262143));
		const y = played === null ? 0 : Math.max(0, Math.min(played + 1, 4095));
		rank[id] = s * 4096 + y;
	}
	return { result, rank };
}

// Upgrades an older index in place without re-reading PGN; readers keep working (WAL).
function prepare(index) {
	const db = new DatabaseSync(index);
	try {
		db.exec('PRAGMA journal_mode = WAL');
		db.exec('PRAGMA synchronous = NORMAL');
		db.exec('PRAGMA cache_size = -131072');
		db.exec('PRAGMA temp_store = FILE');
		db.exec(`PRAGMA threads = ${Math.min(8, CORES)}`);

		const missing = GAME_INDEXES.filter(([name]) => !hasIndex(db, name));
		const steps = missing.length + TEXT_STEPS + FIDE_STEPS + 2;
		let done = 0;
		report('preparing', done, steps);
		const started = Date.now();
		copyTexts(db, (share) => report('preparing', done + Math.floor(share * TEXT_STEPS), steps));
		done += TEXT_STEPS;
		report('preparing', done, steps);
		fideIds(db, (share) => report('preparing', done + Math.floor(share * FIDE_STEPS), steps));
		done += FIDE_STEPS;
		report('preparing', done, steps);
		for (const [name, on] of missing) {
			db.exec(`CREATE INDEX IF NOT EXISTS ${name} ON ${on}`);
			db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
			report('preparing', ++done, steps);
		}
		labels(db, false);
		report('preparing', ++done, steps);
		analyze(db);
		db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
		report('preparing', ++done, steps);
		log(`worker: ${missing.length} indexes, the FIDE ids and the name list added in ${minutes(started)} min`);
		return { prepared: true };
	} finally {
		db.close();
	}
}

function isPrepared(db) {
	if (!GAME_INDEXES.every(([name]) => hasIndex(db, name)) || !hasTable(db, 'meta')) {
		return false;
	}
	const top = db.prepare('SELECT MAX(id) AS top FROM game').get().top ?? 0;
	return (
		metaOf(db, 'labelLayout') === LABEL_LAYOUT &&
		metaOf(db, 'labelsUpTo') === top &&
		metaOf(db, 'gameTexts') === TEXTS_COMPLETE &&
		metaOf(db, 'fideIds') === FIDE_IDS_COMPLETE
	);
}

function copyTexts(db, progress) {
	db.exec(TEXT_SCHEMA);
	db.exec(META_SCHEMA);
	if (metaOf(db, 'gameTexts') === TEXTS_COMPLETE) {
		return;
	}
	const started = Date.now();
	const sources = db.prepare('SELECT id, path, bytes FROM source ORDER BY id').all();
	const top = db.prepare('SELECT MAX(id) AS top FROM game').get().top ?? 0;
	const chunk = db.prepare(
		`SELECT g.id, g.start, g.length FROM game g
		 WHERE g.sourceId = ? AND g.id > ? AND NOT EXISTS (SELECT 1 FROM gametext t WHERE t.id = g.id)
		 ORDER BY g.id LIMIT 5000`,
	);
	const addText = db.prepare('INSERT OR REPLACE INTO gametext (id, body) VALUES (?, ?)');
	let copied = 0;
	let lost = 0;

	for (const source of sources) {
		let handle;
		try {
			handle = fs.openSync(source.path, 'r');
			if (fs.fstatSync(handle).size !== source.bytes) {
				throw new Error('it has changed since it was indexed');
			}
		} catch (error) {
			if (handle !== undefined) fs.closeSync(handle);
			const games = db.prepare('SELECT COUNT(*) AS n FROM game WHERE sourceId = ?').get(source.id).n;
			lost += games;
			log(
				`worker: file ${source.id} (${source.path}) cannot be read (${error.code ?? error.message}): its ${games} games keep no text`,
			);
			continue;
		}
		try {
			let last = 0;
			for (;;) {
				const rows = chunk.all(source.id, last);
				if (rows.length === 0) break;
				db.exec('BEGIN');
				for (const row of rows) {
					const buffer = Buffer.alloc(row.length);
					fs.readSync(handle, buffer, 0, row.length, row.start);
					addText.run(row.id, packText(buffer.toString('utf8').replace(/\r\n/g, '\n').trim()));
				}
				db.exec('COMMIT');
				copied += rows.length;
				last = rows[rows.length - 1].id;
				progress(Math.min(1, last / Math.max(1, top)));
			}
		} finally {
			fs.closeSync(handle);
		}
	}
	db.exec(`INSERT OR REPLACE INTO meta (key, value) VALUES ('gameTexts', ${TEXTS_COMPLETE})`);
	db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
	log(
		`worker: texts of ${copied} games copied into the index in ${minutes(started)} min${lost > 0 ? `, ${lost} without their PGN` : ''}`,
	);
}

function addFideColumns(db) {
	const columns = new Set(
		db
			.prepare(`SELECT name FROM pragma_table_info('game')`)
			.all()
			.map((row) => row.name),
	);
	for (const column of ['whiteFideId', 'blackFideId']) {
		if (!columns.has(column)) {
			db.exec(`ALTER TABLE game ADD COLUMN ${column} INTEGER`);
		}
	}
}

// Resumable: progress is committed with each chunk.
function fideIds(db, progress) {
	addFideColumns(db);
	db.exec(TEXT_SCHEMA);
	db.exec(META_SCHEMA);
	if (metaOf(db, 'fideIds') === FIDE_IDS_COMPLETE) {
		return;
	}
	const started = Date.now();
	const top = db.prepare('SELECT MAX(id) AS top FROM game').get().top ?? 0;
	const chunk = db.prepare('SELECT id, body FROM gametext WHERE id > ? AND id <= ? ORDER BY id LIMIT 5000');
	const setIds = db.prepare('UPDATE game SET whiteFideId = ?, blackFideId = ? WHERE id = ?');
	const setMeta = db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)');
	let last = metaOf(db, 'fideIdsUpTo') ?? 0;
	let found = 0;

	for (;;) {
		const rows = chunk.all(last, top);
		if (rows.length === 0) break;
		db.exec('BEGIN');
		try {
			for (const row of rows) {
				const tags = headerTags(unpackText(row.body));
				const white = fideIdOf(tags.WhiteFideId);
				const black = fideIdOf(tags.BlackFideId);
				if (white !== null || black !== null) {
					setIds.run(white, black, row.id);
					found++;
				}
			}
			last = rows[rows.length - 1].id;
			setMeta.run('fideIdsUpTo', last);
			db.exec('COMMIT');
		} catch (error) {
			if (db.isTransaction) db.exec('ROLLBACK');
			throw error;
		}
		progress(Math.min(1, last / Math.max(1, top)));
	}
	setMeta.run('fideIds', FIDE_IDS_COMPLETE);
	db.exec(`DELETE FROM meta WHERE key = 'fideIdsUpTo'`);
	db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
	log(`worker: FIDE ids read for ${found} games in ${minutes(started)} min`);
}

function metaOf(db, key) {
	return db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value ?? null;
}

function labels(db, rebuild) {
	const started = Date.now();
	let whole = false;
	db.exec('BEGIN');
	try {
		db.exec(META_SCHEMA);
		const top = db.prepare('SELECT MAX(id) AS top FROM game').get().top ?? 0;
		const known = metaOf(db, 'labelsUpTo');
		whole = rebuild || metaOf(db, 'labelLayout') !== LABEL_LAYOUT || known === null || known > top;
		if (!whole && known === top) {
			db.exec('COMMIT');
			return;
		}
		const since = whole ? 0 : known;

		if (whole) {
			db.exec('DROP TABLE IF EXISTS label_text');
			db.exec('DROP TABLE IF EXISTS label');
		}
		db.exec(LABEL_SCHEMA);
		let text = true;
		try {
			db.exec(LABEL_TEXT);
		} catch (error) {
			text = false;
			log(`worker: no text index for names (${error.message}); name search scans the list instead`);
		}

		db.exec('DROP TABLE IF EXISTS temp.fresh');
		db.prepare(
			`CREATE TEMP TABLE fresh AS
			 SELECT ${LABEL_PLAYER} AS kind, name, COUNT(*) AS games, MAX(elo) AS topElo FROM (
			   SELECT white AS name, whiteElo AS elo FROM game WHERE id > ?1
			   UNION ALL
			   SELECT black, blackElo FROM game WHERE id > ?1
			 ) GROUP BY name
			 UNION ALL
			 SELECT ${LABEL_EVENT}, event, COUNT(*), NULL FROM game WHERE id > ?1 AND event IS NOT NULL GROUP BY event`,
		).run(since);
		const before = db.prepare('SELECT COALESCE(MAX(id), 0) AS top FROM label').get().top;
		if (!whole) {
			db.exec(
				`UPDATE label SET games = label.games + fresh.games,
				        topElo = CASE WHEN label.topElo IS NULL OR fresh.topElo > label.topElo THEN fresh.topElo ELSE label.topElo END
				 FROM fresh WHERE label.kind = fresh.kind AND label.name = fresh.name`,
			);
		}
		db.exec(
			`INSERT INTO label (kind, name, games, topElo)
			 SELECT kind, name, games, topElo FROM fresh
			 WHERE NOT EXISTS (SELECT 1 FROM label l WHERE l.kind = fresh.kind AND l.name = fresh.name)
			 ORDER BY kind, name`,
		);
		db.exec('DROP TABLE temp.fresh');

		// Folded in JavaScript: SQLite has no Unicode case folding or diacritic stripping.
		const unfolded = db.prepare('SELECT id, name FROM label WHERE id > ? AND fold IS NULL ORDER BY id LIMIT 20000');
		const setFold = db.prepare('UPDATE label SET fold = ? WHERE id = ?');
		for (let last = before; ;) {
			const rows = unfolded.all(last);
			if (rows.length === 0) {
				break;
			}
			for (const row of rows) {
				setFold.run(fold(row.name), row.id);
			}
			last = rows[rows.length - 1].id;
		}

		if (text) {
			if (whole) {
				db.exec(`INSERT INTO label_text (label_text) VALUES ('rebuild')`);
			} else {
				db.prepare('INSERT INTO label_text (rowid, fold) SELECT id, fold FROM label WHERE id > ?').run(before);
			}
		}
		const setMeta = db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)');
		setMeta.run('labelsUpTo', top);
		setMeta.run('labelLayout', LABEL_LAYOUT);
		db.exec('COMMIT');
	} catch (error) {
		if (db.isTransaction) db.exec('ROLLBACK');
		throw error;
	}
	const count = db.prepare('SELECT COUNT(*) AS n FROM label').get().n;
	log(`worker: name list ${whole ? 'built' : 'updated'} (${count} names and events) in ${minutes(started)} min`);
}

// Sampled: a full ANALYZE of the position tables takes hours.
function analyze(db) {
	db.exec('PRAGMA analysis_limit = 2000');
	db.exec('ANALYZE game');
	if (hasTable(db, 'label')) {
		db.exec('ANALYZE label');
	}
}

function forgetSource(db, sourceId) {
	for (let bucket = 0; hasTable(db, 'bucket') && bucket < BUCKETS; bucket++) {
		for (const table of [heapOf(bucket), positionsOf(bucket)]) {
			if (hasTable(db, table)) {
				db.prepare(`DELETE FROM ${table} WHERE gameId IN (SELECT id FROM game WHERE sourceId = ?)`).run(sourceId);
			}
		}
		db.exec(`DROP TABLE IF EXISTS ${treeOf(bucket)}`);
		db.exec(heapTable(bucket));
	}
	if (hasTable(db, 'gametext')) {
		db.prepare('DELETE FROM gametext WHERE id IN (SELECT id FROM game WHERE sourceId = ?)').run(sourceId);
	}
	db.prepare('DELETE FROM game WHERE sourceId = ?').run(sourceId);
	if (hasTable(db, 'meta')) {
		db.exec(`DELETE FROM meta WHERE key = 'labelsUpTo'`);
	}
}

class Appender {
	static ROWS = 32;

	constructor(db) {
		const many = Array(Appender.ROWS).fill('(?, ?, ?, ?)').join(', ');
		this.batch = [];
		this.single = [];
		this.waiting = [];
		for (let bucket = 0; bucket < BUCKETS; bucket++) {
			this.batch.push(db.prepare(`INSERT INTO ${heapOf(bucket)} (key, gameId, ply, moveId) VALUES ${many}`));
			this.single.push(db.prepare(`INSERT INTO ${heapOf(bucket)} (key, gameId, ply, moveId) VALUES (?, ?, ?, ?)`));
			this.waiting.push([]);
		}
	}

	add(key, gameId, ply, moveId) {
		const bucket = key[0];
		const waiting = this.waiting[bucket];
		waiting.push(key, gameId, ply, moveId);
		if (waiting.length === Appender.ROWS * 4) {
			this.batch[bucket].run(...waiting);
			waiting.length = 0;
		}
	}

	flush() {
		for (let bucket = 0; bucket < BUCKETS; bucket++) {
			const waiting = this.waiting[bucket];
			for (let at = 0; at < waiting.length; at += 4) {
				this.single[bucket].run(waiting[at], waiting[at + 1], waiting[at + 2], waiting[at + 3]);
			}
			waiting.length = 0;
		}
	}
}

class Budget {
	constructor() {
		this.shares = new Map();
		this.done = new Map();
	}

	plan(name, units) {
		this.shares.set(name, units);
		this.done.set(name, 0);
	}

	phase(name, units) {
		this.done.set(name, units);
		this.report();
	}

	report() {
		let total = 0;
		let done = 0;
		for (const [name, units] of this.shares) {
			total += units;
			done += Math.min(units, this.done.get(name) ?? 0);
		}
		report('counting', done, Math.max(total, 1));
	}

	finish() {
		for (const [name, units] of this.shares) {
			this.done.set(name, units);
		}
		this.report();
	}
}

function hasTable(db, name) {
	return db.prepare(`SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) !== undefined;
}

function hasIndex(db, name) {
	return db.prepare(`SELECT 1 AS found FROM sqlite_master WHERE type = 'index' AND name = ?`).get(name) !== undefined;
}

function minutes(since) {
	return ((Date.now() - since) / 60000).toFixed(1);
}

class ReplayPool {
	constructor(size, maxPly) {
		this.idle = [];
		this.waiting = [];
		this.workers = [];
		this.failure = null;
		this.closed = false;

		for (let at = 0; at < size; at++) {
			const worker = new Worker(unpacked(path.join(__dirname, 'replay-worker.js')), { workerData: { maxPly } });
			worker.task = null;
			worker.on('message', (message) => this.settle(worker, message));
			worker.on('error', (error) => this.fail(error));
			worker.on('exit', (code) => {
				if (!this.closed) this.fail(new Error(`A replay worker stopped unexpectedly (exit code ${code}).`));
			});
			this.workers.push(worker);
			this.idle.push(worker);
		}
	}

	replay(games, { positions, pack }) {
		return new Promise((resolve, reject) => {
			if (this.failure) {
				reject(this.failure);
				return;
			}
			this.waiting.push({ games, positions, pack, resolve, reject });
			this.next();
		});
	}

	next() {
		while (this.idle.length > 0 && this.waiting.length > 0) {
			const worker = this.idle.pop();
			const task = this.waiting.shift();
			worker.task = task;
			worker.postMessage({ games: task.games, positions: task.positions, pack: task.pack });
		}
	}

	settle(worker, message) {
		const task = worker.task;
		worker.task = null;
		this.idle.push(worker);
		if (message.error) {
			task?.reject(new Error(message.error));
		} else {
			task?.resolve(message);
		}
		this.next();
	}

	fail(error) {
		if (this.failure) return;
		this.failure = error;
		for (const worker of this.workers) {
			worker.task?.reject(error);
			worker.task = null;
		}
		for (const task of this.waiting.splice(0)) {
			task.reject(error);
		}
	}

	close() {
		this.closed = true;
		for (const worker of this.workers) {
			void worker.terminate();
		}
	}
}

function number(value) {
	if (value === null || value === undefined || value === '') return null;
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : null;
}

function year(date) {
	const found = /^(\d{4})/.exec(date ?? '');
	return found ? Number(found[1]) : null;
}

function playedOn(date) {
	const found = /^(\d{4})\.(\d{2})\.(\d{2})$/.exec((date ?? '').trim());
	return found ? `${found[1]}-${found[2]}-${found[3]}` : null;
}

function strength(whiteElo, blackElo) {
	if (whiteElo === null && blackElo === null) return null;
	return (whiteElo ?? 0) + (blackElo ?? 0);
}

if (parentPort) {
	build(workerData).then(
		(counted) => parentPort.postMessage({ type: 'done', ...counted }),
		(error) => parentPort.postMessage({ type: 'failed', message: error.message }),
	);
}

module.exports = { build, keyOf, nameKey, isPrepared, BUCKETS, positionsOf, treeOf };
