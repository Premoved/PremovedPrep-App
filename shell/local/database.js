'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { DatabaseSync } = require('node:sqlite');
const { Worker } = require('node:worker_threads');

const { isPrepared } = require('./index-worker');
const { unpacked } = require('./asar');
const { QueryPool } = require('./query-pool');
const { Estimate } = require('./estimate');
const { appendLog } = require('./log-file');

const DEFAULT_MAX_PLY = 40;

const INDEX_VERSION = 3;

const POSITIONS_VERSION = 1;

// Disk a run takes per PGN byte, measured on TWIC and LumbrasGigabase, with some room.
const SEARCH_PER_PGN_BYTE = 1.1;
const POSITIONS_PER_PGN_BYTE = 1.45;

const TIGHT = 1.2;

const LAYOUT = 4;

const EXPORT_FORMAT = 1;

// Not roaming (large, rebuildable); not "databases": Chromium clears that name at start-up.
function databaseFolder(userData) {
	if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
		return path.join(process.env.LOCALAPPDATA, 'PremovedPrep', 'Databases');
	}
	return path.join(userData, 'local-databases');
}

const OLD_FOLDERS = ['local-databases', 'databases'];

// Names Windows reserves for devices, whatever the extension.
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

class Databases {
	constructor(settings, directory, emit, stayAwake = () => {}) {
		this.settings = settings;
		this.directory = databaseFolder(directory);
		this.oldFolders = OLD_FOLDERS.map((name) => path.join(directory, name)).filter((old) => old !== this.directory);
		this.emit = emit;
		this.building = new Map();
		this.progress = new Map();
		// Runs stopped on purpose (Stop, Remove, closing the app): their end is not a failure.
		this.stopped = new Set();
		this.preparing = new Map();
		this.copying = new Set();
		this.stayAwake = stayAwake;
		this.awake = false;
		this.queries = new QueryPool({ fast: 15_000, heavy: 30_000 }, { log: (text) => this.log('-', text) });
		this.forgetImports();
		this.relocate();
		this.adoptCombined();
	}

	// Kept awake while indexing: sleep would stretch a long index until the next morning.
	keepAwake() {
		const busy = this.building.size + this.preparing.size + this.copying.size > 0;
		if (busy === this.awake) {
			return;
		}
		this.awake = busy;
		this.log('-', busy ? 'keeping the computer awake while databases are busy' : 'the computer may sleep again');
		this.stayAwake(busy, (text) => this.log('-', text));
	}

	showProgress(id, estimate, stage, done, total, { indexBytes = 0, shown = null, space = null } = {}) {
		const frame = {
			...(shown ?? { stage, done, total }),
			...estimate.update(stage, done, total, indexBytes),
			at: Date.now(),
			space: space ? tightSpace(space.file, space.expected, indexBytes) : null,
		};
		this.progress.set(id, frame);
		this.emit('db.progress', { databaseId: id, ...frame });
	}

	positionEntries() {
		return this.settings.value.positionDatabases ?? [];
	}

	positionEntry(id) {
		return this.positionEntries().find((entry) => entry.id === id) ?? null;
	}

	positionsFor(databaseId) {
		return this.positionEntries().find((entry) => entry.databaseId === databaseId) ?? null;
	}

	positionFile(entry) {
		return entry.combined ? (this.entry(entry.databaseId)?.index ?? entry.index) : entry.index;
	}

	writePositions(id, patch) {
		this.settings.update({
			positionDatabases: this.positionEntries().map((entry) => (entry.id === id ? { ...entry, ...patch } : entry)),
		});
	}

	adoptCombined() {
		const adopted = [];
		const tops = new Map();
		for (const entry of this.settings.value.databases) {
			if (entry.ready !== true || entry.version !== INDEX_VERSION || this.positionsFor(entry.id)) {
				continue;
			}
			let found = null;
			try {
				const db = new DatabaseSync(entry.index);
				try {
					const top = db.prepare('SELECT MAX(id) AS top FROM game').get().top ?? 0;
					tops.set(entry.id, top);
					if (tableIn(db, 'bucket') && tableIn(db, 'pos_00') && tableIn(db, 'meta')) {
						let upTo = metaIn(db, 'gamesUpTo');
						if (upTo === null) {
							upTo = top;
							db.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('gamesUpTo', ?)`).run(upTo);
						}
						const positions = db.prepare('SELECT COALESCE(SUM(positions), 0) AS n FROM bucket').get().n;
						found = { upTo, positions };
					}
				} finally {
					db.close();
				}
			} catch (error) {
				this.log(entry.id, `start-up: could not look for positions in ${entry.index}: ${error.message}`);
				continue;
			}
			if (found) {
				const id = this.settings.takeDatabaseId();
				adopted.push({
					id,
					databaseId: entry.id,
					index: entry.index,
					combined: true,
					ready: true,
					upTo: found.upTo,
					positions: found.positions,
					maxPly: entry.maxPly ?? DEFAULT_MAX_PLY,
					version: POSITIONS_VERSION,
					failure: null,
					updatedAt: entry.updatedAt,
				});
				this.log(id, `start-up: positions of #${entry.id} listed apart, kept in the same file`);
			}
		}
		if (adopted.length > 0 || tops.size > 0) {
			this.settings.update({
				databases: this.settings.value.databases.map((entry) =>
					tops.has(entry.id) && entry.topId === undefined ? { ...entry, topId: tops.get(entry.id) } : entry,
				),
				positionDatabases: [...this.positionEntries(), ...adopted],
			});
		}
	}

	forgetImports() {
		const databases = this.settings.value.databases;
		const unfinished = databases.filter((entry) => entry.importing === true);
		if (unfinished.length === 0) {
			return;
		}
		for (const entry of unfinished) {
			this.log(entry.id, 'start-up: import not finished, removed');
			removeGroup(`${entry.index}.part`);
		}
		this.settings.update({ databases: databases.filter((entry) => entry.importing !== true) });
	}

	// Moves old or numbered index names into the folder; a locked one stays where it is.
	relocate() {
		// First, so what is logged below lands in the log carried over.
		for (const old of this.oldFolders) {
			const log = path.join(old, 'indexing.log');
			if (fs.existsSync(log) && !fs.existsSync(path.join(this.directory, 'indexing.log'))) {
				try {
					fs.mkdirSync(this.directory, { recursive: true });
					fs.renameSync(log, path.join(this.directory, 'indexing.log'));
				} catch {
					// The old log is only history.
				}
			}
		}
		const databases = this.settings.value.databases;
		const taken = new Set(
			this.positionEntries()
				.filter((entry) => !entry.combined)
				.map((entry) => path.basename(entry.index).toLowerCase()),
		);
		let changed = false;
		const moved = databases.map((entry) => {
			const index = path.join(this.directory, this.fileNameFor(entry, taken));
			taken.add(path.basename(index).toLowerCase());
			if (samePath(entry.index, index)) {
				return entry;
			}
			fs.mkdirSync(this.directory, { recursive: true });
			if (!fs.existsSync(entry.index)) {
				changed = true;
				return { ...entry, index };
			}
			if (!this.moveIndexGroup(entry.index, index)) {
				taken.delete(path.basename(index).toLowerCase());
				taken.add(path.basename(entry.index).toLowerCase());
				return entry;
			}
			this.log(entry.id, `moved ${entry.index} to ${index}`);
			changed = true;
			return { ...entry, index };
		});
		if (changed) {
			this.settings.update({ databases: moved });
		}
	}

	fileNameFor(entry, taken) {
		const current = path.basename(entry.index ?? '');
		let base = String(entry.name ?? '')
			.normalize('NFC')
			.replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
			.replace(/\s+/g, ' ')
			.trim()
			.replace(/[. ]+$/, '')
			.slice(0, 80)
			.trim();
		if (base.length === 0 || RESERVED.test(base)) {
			base = `Database ${entry.id}`;
		}
		const onDisk = (name) =>
			name.toLowerCase() !== current.toLowerCase() && fs.existsSync(path.join(this.directory, name));
		for (let copy = 1; ; copy++) {
			const name = copy === 1 ? `${base}.sqlite` : `${base} (${copy}).sqlite`;
			if (!taken.has(name.toLowerCase()) && !onDisk(name)) {
				return name;
			}
		}
	}

	// Main file, -wal and -shm move as one; a partial failure rolls back what moved.
	moveIndexGroup(from, to) {
		const done = [];
		for (const suffix of ['', '-wal', '-shm']) {
			const source = `${from}${suffix}`;
			if (!fs.existsSync(source)) {
				continue;
			}
			try {
				fs.renameSync(source, `${to}${suffix}`);
				done.push(suffix);
			} catch (error) {
				for (const back of done) {
					try {
						fs.renameSync(`${to}${back}`, `${from}${back}`);
					} catch {
						// Best effort: the group is left wherever it landed.
					}
				}
				this.log('-', `failed to move ${from} out of Chromium's way: ${error.message}`);
				return false;
			}
		}
		return true;
	}

	list() {
		return this.settings.value.databases.map((entry) => ({
			...card(entry),
			running: this.building.has(entry.id) || this.copying.has(entry.id),
			progress: this.progress.get(entry.id) ?? null,
		}));
	}

	async repair() {
		this.sweep();
		for (const entry of [...this.settings.value.databases]) {
			const stale = entry.version !== INDEX_VERSION;
			const unfinished = !stale && entry.ready !== true && fs.existsSync(entry.index);
			if (!stale && !unfinished) {
				if (entry.ready !== true || !fs.existsSync(entry.index)) {
					this.log(entry.id, `start-up: left alone (ready ${entry.ready === true}, ${describe(entry.index)})`);
				}
				continue;
			}
			this.log(entry.id, `start-up: ${stale ? `rebuilding, index version ${entry.version}` : 'resuming'}`);
			try {
				await (stale ? this.rebuild(entry.id) : this.resume(entry.id));
			} catch {
				// run() has already recorded the reason on the entry and announced it.
			}
		}
		await this.prepareAll();
		for (const entry of [...this.positionEntries()]) {
			if (entry.ready === true || !fs.existsSync(this.positionFile(entry))) {
				continue;
			}
			this.log(entry.id, 'start-up: carrying on with the positions');
			try {
				await this.updatePositions(entry.id);
			} catch {
				// Recorded on the entry and announced.
			}
		}
	}

	async prepareAll() {
		for (const entry of [...this.settings.value.databases]) {
			if (entry.ready !== true || entry.version !== INDEX_VERSION || this.building.has(entry.id)) {
				continue;
			}
			if (prepared(entry)) {
				continue;
			}
			try {
				await this.prepare(entry.id);
			} catch {
				// Logged; the next start tries again, and searches work meanwhile, only slower.
			}
		}
	}

	prepare(id) {
		const entry = this.entry(id);
		if (!entry || this.preparing.has(id) || this.building.has(id) || this.copying.has(id)) {
			return Promise.resolve(false);
		}
		this.log(id, `preparing: indexes, FIDE ids and the name list, ${freeSpace(this.directory)}`);

		return new Promise((resolve, reject) => {
			const worker = new Worker(unpacked(path.join(__dirname, 'index-worker.js')), {
				workerData: { index: entry.index, prepareOnly: true, sources: [], maxPly: entry.maxPly },
			});
			this.preparing.set(id, worker);
			const estimate = new Estimate();
			this.keepAwake();
			let answered = false;
			const release = () => {
				if (this.preparing.get(id) === worker) {
					this.preparing.delete(id);
					this.progress.delete(id);
					this.keepAwake();
				}
			};

			worker.on('message', (message) => {
				if (message.type === 'log') {
					this.log(id, message.text);
					return;
				}
				if (message.type === 'progress') {
					this.showProgress(id, estimate, message.stage, message.done, message.total);
					return;
				}
				answered = true;
				release();
				this.emit('db.changed', {});
				if (message.type === 'done') {
					this.log(id, 'prepared');
					resolve(true);
				} else {
					this.log(id, `preparing failed: ${message.message}`);
					reject(new Error(message.message));
				}
				void worker.terminate();
			});
			worker.on('error', (error) => {
				answered = true;
				release();
				this.log(id, `preparing failed: ${error.message}`);
				this.emit('db.changed', {});
				reject(error);
			});
			worker.on('exit', (code) => {
				release();
				if (!answered) {
					this.log(id, `preparing stopped (exit code ${code})`);
					this.emit('db.changed', {});
					resolve(false);
				}
			});
		});
	}

	// Resolves when the preparing thread has ended: until then it may hold the write lock.
	async stopPreparing(id) {
		const worker = this.preparing.get(id);
		if (!worker) {
			return;
		}
		this.log(id, 'preparing stopped, to be carried on later');
		this.preparing.delete(id);
		this.progress.delete(id);
		this.keepAwake();
		await worker.terminate();
	}

	async add(file, name) {
		const existing = this.settings.value.databases.find((entry) => sourcesOf(entry).some((one) => one.path === file));
		if (existing) {
			return card(existing);
		}

		fs.mkdirSync(this.directory, { recursive: true });
		const bytes = fs.statSync(file).size;
		roomToIndex(this.directory, bytes * SEARCH_PER_PGN_BYTE);
		const id = this.settings.takeDatabaseId();
		const label = name ?? path.basename(file).replace(/\.pgn$/i, '');
		const taken = new Set(this.settings.value.databases.map((entry) => path.basename(entry.index).toLowerCase()));
		const entry = {
			id,
			name: label,
			sources: [{ path: file, bytes }],
			index: path.join(this.directory, this.fileNameFor({ id, name: label, index: '' }, taken)),
			failure: null,
			games: 0,
			positions: 0,
			maxPly: DEFAULT_MAX_PLY,
			indexedSources: 0,
			version: INDEX_VERSION,
			ready: false,
			updatedAt: new Date().toISOString(),
		};
		this.settings.update({ databases: [...this.settings.value.databases, entry] });
		this.emit('db.changed', {});

		try {
			const { replaced, ...counted } = await this.build(entry, true);
			this.write(id, { ...counted, ready: true, failure: null, updatedAt: new Date().toISOString() });
		} catch (error) {
			this.failed(id, entry.name, error);
			// A partial index is kept to resume; a file that never indexed anything is dropped.
			if (indexedGames(this.entry(id)) === 0) {
				this.drop(id);
			}
			this.emit('db.changed', {});
			throw error;
		}

		this.emit('db.changed', {});
		return card(this.entry(id));
	}

	build(entry, restart = false) {
		// One worker per index: two writing the same file at once would corrupt it.
		if (this.building.has(entry.id)) {
			return Promise.reject(new Error('This database is already being indexed.'));
		}
		if (this.copying.has(entry.id)) {
			return Promise.reject(new Error('Wait for the export of this database to finish.'));
		}
		this.log(
			entry.id,
			`run: ${restart ? 'from nothing' : 'carrying on'}, ${describe(entry.index)}, ${freeSpace(this.directory)}`,
		);

		const job = new Promise((resolve, reject) => {
			const worker = new Worker(unpacked(path.join(__dirname, 'index-worker.js')), {
				workerData: {
					mode: 'games',
					sources: sourcesOf(entry),
					index: entry.index,
					restart,
				},
			});
			this.building.set(entry.id, worker);
			const estimate = new Estimate(null, { counting: false });
			const expected = pgnBytes(entry) * SEARCH_PER_PGN_BYTE;
			this.keepAwake();
			let answered = false;
			const release = () => {
				answered = true;
				if (this.building.get(entry.id) === worker) {
					this.building.delete(entry.id);
					this.progress.delete(entry.id);
					this.keepAwake();
				}
			};

			worker.on('message', (message) => {
				if (message.type === 'log') {
					this.log(entry.id, message.text);
					return;
				}
				if (message.type === 'progress') {
					this.showProgress(entry.id, estimate, message.stage, message.done, message.total, {
						indexBytes: diskSize(entry.index),
						space: { file: entry.index, expected },
					});
					return;
				}
				release();
				if (message.type === 'done') {
					this.log(entry.id, `done: ${message.games} games`);
					resolve({
						games: message.games,
						topId: message.top,
						replaced: message.replaced,
						indexedSources: message.indexedSources,
						version: INDEX_VERSION,
					});
				} else {
					this.log(entry.id, `failed: ${message.message}`);
					reject(new Error(message.message));
				}
				void worker.terminate();
			});

			worker.on('error', (error) => {
				release();
				this.log(entry.id, `failed: ${error.message}`);
				reject(error);
			});
			worker.on('exit', (code) => {
				if (!answered) {
					this.log(entry.id, `stopped part way (exit code ${code})`);
				}
				release();
				// A stopped worker exits non-zero too; 'done'/'failed' may have settled it already.
				if (code !== 0) {
					reject(new Error('Indexing stopped.'));
				}
			});
		});

		return job;
	}

	async append(id, file) {
		fs.mkdirSync(this.directory, { recursive: true });
		const entry = this.entry(id);
		if (!entry) {
			throw new Error(`No database with id ${id}`);
		}
		if (entry.version !== INDEX_VERSION) {
			throw new Error('Rebuild this database before adding files to it.');
		}
		if (sourcesOf(entry).some((source) => source.path === file)) {
			return card(entry);
		}
		this.notWhileCounting(id);
		const bytes = fs.statSync(file).size;
		roomToIndex(this.directory, bytes * SEARCH_PER_PGN_BYTE);

		const sources = [...sourcesOf(entry), { path: file, bytes }];
		this.write(id, { sources, ready: false });
		this.emit('db.changed', {});
		return this.run(id, false);
	}

	async resume(id) {
		fs.mkdirSync(this.directory, { recursive: true });
		if (!this.entry(id)) {
			throw new Error(`No database with id ${id}`);
		}
		this.notWhileCounting(id);
		this.write(id, { ready: false });
		this.emit('db.changed', {});
		return this.run(id, false);
	}

	async rebuild(id) {
		fs.mkdirSync(this.directory, { recursive: true });
		const entry = this.entry(id);
		if (!entry) {
			throw new Error(`No database with id ${id}`);
		}
		// Rebuilding deletes the index first: without every PGN it was made from, games are lost.
		const absent = sourcesOf(entry).find((source) => !path.isAbsolute(source.path) || !fs.existsSync(source.path));
		if (absent) {
			throw new Error(
				`"${path.win32.basename(absent.path)}" is not on this computer, so this database cannot be rebuilt.`,
			);
		}
		this.notWhileCounting(id);
		// Its games get new ids: positions built from the old ones would point at the wrong games.
		const positions = this.positionsFor(id);
		if (positions) {
			this.log(positions.id, `removed: #${id} is indexed again from its PGNs`);
			await this.dropPositions(positions.id, { strip: false });
		}
		this.write(id, { ready: false, version: INDEX_VERSION });
		this.emit('db.changed', {});
		return this.run(id, true);
	}

	notWhileCounting(databaseId) {
		const positions = this.positionsFor(databaseId);
		if (positions && this.building.has(positions.id)) {
			throw new Error('Wait for the positions of this database to finish counting, or stop them.');
		}
	}

	async run(id, restart) {
		await this.stopPreparing(id);
		await this.close(id);
		this.write(id, { failure: null });
		try {
			const { replaced, ...counted } = await this.build(this.entry(id), restart);
			this.write(id, { ...counted, ready: true, failure: null, updatedAt: new Date().toISOString() });
			const positions = this.positionsFor(id);
			if (replaced > 0 && positions && !positions.combined) {
				this.writePositions(positions.id, { outdated: true });
			}
			this.emit('db.changed', {});
			return card(this.entry(id));
		} catch (error) {
			this.write(id, { ready: false });
			this.failed(id, this.entry(id)?.name ?? null, error);
			this.emit('db.changed', {});
			throw error;
		}
	}

	// Kept on the entry, so a page opened later or after a restart still sees why.
	failed(id, name, error) {
		if (this.stopped.delete(id)) {
			return;
		}
		const message = reasonFor(error);
		if (this.entry(id)) {
			this.write(id, { failure: message });
		} else if (this.positionEntry(id)) {
			this.writePositions(id, { failure: message });
		}
		this.emit('db.failed', { databaseId: id, name, message });
	}

	cancel(id) {
		const worker = this.building.get(id);
		if (!worker) {
			return false;
		}
		this.log(id, 'stop requested (Stop, or the application closing)');
		this.stopped.add(id);
		void worker.terminate();
		this.building.delete(id);
		this.progress.delete(id);
		this.keepAwake();
		return true;
	}

	roomForPgn(file) {
		roomToIndex(this.directory, fs.statSync(file).size * SEARCH_PER_PGN_BYTE);
	}

	positionsList() {
		return this.positionEntries().map((entry) => this.positionsCard(entry));
	}

	positionsCard(entry) {
		const search = this.entry(entry.databaseId);
		const file = this.positionFile(entry);
		const running = this.building.has(entry.id);
		return {
			id: entry.id,
			databaseId: entry.databaseId,
			name: search?.name ?? entry.name ?? '',
			location: file,
			combined: entry.combined === true,
			bytes: entry.combined ? null : diskSize(file),
			positions: entry.positions ?? 0,
			newGames: entry.ready === true ? Math.max(0, (search?.topId ?? 0) - (entry.upTo ?? 0)) : 0,
			outdated: entry.outdated === true,
			ready: entry.ready === true,
			paused: entry.ready !== true && !running && fs.existsSync(file),
			failure: running ? null : (entry.failure ?? null),
			running,
			progress: this.progress.get(entry.id) ?? null,
			updatedAt: entry.updatedAt,
		};
	}

	positionCandidates() {
		const free = freeBytes(this.directory);
		return {
			free,
			databases: this.settings.value.databases
				.filter((entry) => !this.positionsFor(entry.id))
				.map((entry) => ({
					databaseId: entry.id,
					name: entry.name,
					needed: Math.round(pgnBytes(entry) * POSITIONS_PER_PGN_BYTE),
					available:
						entry.ready === true &&
						entry.version === INDEX_VERSION &&
						!this.building.has(entry.id) &&
						!this.copying.has(entry.id),
				})),
		};
	}

	addPositions(databaseId) {
		return this.countPositions(this.newPositions(databaseId), true);
	}

	newPositions(databaseId) {
		const search = this.entry(databaseId);
		if (!search) {
			throw new Error(`No database with id ${databaseId}`);
		}
		if (this.positionsFor(databaseId)) {
			throw new Error('This database already has its positions.');
		}
		if (search.ready !== true || this.building.has(databaseId) || this.copying.has(databaseId)) {
			throw new Error('Positions can be added once the database has finished indexing.');
		}
		roomToIndex(this.directory, pgnBytes(search) * POSITIONS_PER_PGN_BYTE);

		const id = this.settings.takeDatabaseId();
		const taken = new Set(
			[...this.settings.value.databases, ...this.positionEntries()].map((entry) =>
				path.basename(entry.index).toLowerCase(),
			),
		);
		const base = path.basename(search.index).replace(/\.sqlite$/i, '');
		let index = path.join(this.directory, `${base}.positions.sqlite`);
		for (let copy = 2; taken.has(path.basename(index).toLowerCase()) || fs.existsSync(index); copy++) {
			index = path.join(this.directory, `${base}.positions (${copy}).sqlite`);
		}
		const entry = {
			id,
			databaseId,
			index,
			combined: false,
			ready: false,
			upTo: 0,
			positions: 0,
			maxPly: search.maxPly ?? DEFAULT_MAX_PLY,
			version: POSITIONS_VERSION,
			failure: null,
			updatedAt: new Date().toISOString(),
		};
		this.settings.update({ positionDatabases: [...this.positionEntries(), entry] });
		this.emit('db.changed', {});
		return id;
	}

	updatePositions(id) {
		return this.countPositions(id, this.checkUpdate(id));
	}

	checkUpdate(id) {
		const entry = this.positionEntry(id);
		if (!entry) {
			throw new Error(`No position database with id ${id}`);
		}
		const search = this.entry(entry.databaseId);
		if (!search || search.ready !== true || this.building.has(entry.databaseId)) {
			throw new Error('Wait for the database to finish indexing, then update its positions.');
		}
		if (this.building.has(id)) {
			throw new Error('These positions are already being counted.');
		}
		return entry.outdated === true && !entry.combined;
	}

	async countPositions(id, restart) {
		await this.close(id);
		this.writePositions(id, { failure: null, ...(restart ? { ready: false, upTo: 0, positions: 0 } : {}) });
		try {
			const counted = await this.buildPositions(this.positionEntry(id), restart);
			this.writePositions(id, {
				...counted,
				ready: true,
				outdated: false,
				failure: null,
				updatedAt: new Date().toISOString(),
			});
			this.emit('db.changed', {});
			return this.positionsCard(this.positionEntry(id));
		} catch (error) {
			// A cut-short first count resumes later; a cut-short update keeps the old count.
			if (restart || this.positionEntry(id)?.upTo === 0) {
				this.writePositions(id, { ready: false });
			}
			this.failed(id, this.entry(this.positionEntry(id)?.databaseId)?.name ?? null, error);
			this.emit('db.changed', {});
			throw error;
		}
	}

	buildPositions(entry, restart) {
		if (this.building.has(entry.id)) {
			return Promise.reject(new Error('These positions are already being counted.'));
		}
		const search = this.entry(entry.databaseId);
		const file = this.positionFile(entry);
		this.log(
			entry.id,
			`positions of #${entry.databaseId}: ${restart ? 'from nothing' : 'carrying on'}, ${freeSpace(this.directory)}`,
		);

		return new Promise((resolve, reject) => {
			const worker = new Worker(unpacked(path.join(__dirname, 'index-worker.js')), {
				workerData: {
					mode: 'positions',
					index: file,
					games: search.index,
					maxPly: entry.maxPly ?? DEFAULT_MAX_PLY,
					restart,
				},
			});
			this.building.set(entry.id, worker);
			const estimate = new Estimate(this.settings.value.countingSpeed, { perUnit: 38 });
			const expected = entry.combined ? null : pgnBytes(search) * POSITIONS_PER_PGN_BYTE;
			this.keepAwake();
			let answered = false;
			const release = () => {
				answered = true;
				const speed = estimate.countSecondsPerByte();
				if (speed !== null) {
					this.settings.update({ countingSpeed: speed });
				}
				if (this.building.get(entry.id) === worker) {
					this.building.delete(entry.id);
					this.progress.delete(entry.id);
					this.keepAwake();
				}
			};

			worker.on('message', (message) => {
				if (message.type === 'log') {
					this.log(entry.id, message.text);
					return;
				}
				if (message.type === 'progress') {
					const share = message.total > 0 ? Math.min(1, message.done / message.total) : 0;
					const whole = message.stage === 'reading' ? 0.7 * share : 0.7 + 0.3 * share;
					this.showProgress(entry.id, estimate, message.stage, message.done, message.total, {
						indexBytes: diskSize(file),
						shown: { stage: 'counting', done: Math.round(whole * 1000), total: 1000 },
						space: expected === null ? null : { file, expected },
					});
					return;
				}
				release();
				if (message.type === 'done') {
					this.log(entry.id, `positions done: ${message.positions} positions, up to game ${message.upTo}`);
					resolve({ positions: message.positions, upTo: message.upTo, version: POSITIONS_VERSION });
				} else {
					this.log(entry.id, `positions failed: ${message.message}`);
					reject(new Error(message.message));
				}
				void worker.terminate();
			});
			worker.on('error', (error) => {
				release();
				this.log(entry.id, `positions failed: ${error.message}`);
				reject(error);
			});
			worker.on('exit', (code) => {
				if (!answered) {
					this.log(entry.id, `positions stopped part way (exit code ${code})`);
				}
				release();
				if (code !== 0) {
					reject(new Error('Indexing stopped.'));
				}
			});
		});
	}

	async removePositions(id) {
		const entry = this.positionEntry(id);
		if (!entry) {
			return false;
		}
		await this.dropPositions(id);
		this.emit('db.changed', {});
		return true;
	}

	async dropPositions(id, { strip = true } = {}) {
		const entry = this.positionEntry(id);
		if (!entry) {
			return;
		}
		this.cancel(id);
		await this.close(id);
		this.settings.update({ positionDatabases: this.positionEntries().filter((one) => one.id !== id) });
		if (!entry.combined) {
			this.log(id, 'positions removed, with their file');
			removeGroup(entry.index);
			return;
		}
		const search = this.entry(entry.databaseId);
		if (!search || !strip) {
			return;
		}
		this.log(id, `positions removed from ${search.index}`);
		try {
			await this.stripPositions(search);
		} catch (error) {
			this.log(search.id, `positions not taken out of the file: ${error.message}`);
		}
	}

	stripPositions(search) {
		return new Promise((resolve, reject) => {
			const worker = new Worker(unpacked(path.join(__dirname, 'index-worker.js')), {
				workerData: { mode: 'strip', index: search.index },
			});
			this.building.set(search.id, worker);
			const estimate = new Estimate();
			this.keepAwake();
			const release = () => {
				if (this.building.get(search.id) === worker) {
					this.building.delete(search.id);
					this.progress.delete(search.id);
					this.keepAwake();
					this.emit('db.changed', {});
				}
			};
			worker.on('message', (message) => {
				if (message.type === 'log') {
					this.log(search.id, message.text);
					return;
				}
				if (message.type === 'progress') {
					this.showProgress(search.id, estimate, message.stage, message.done, message.total);
					return;
				}
				release();
				void worker.terminate();
				if (message.type === 'done') {
					resolve(message);
				} else {
					reject(new Error(message.message));
				}
			});
			worker.on('error', (error) => {
				release();
				reject(error);
			});
			worker.on('exit', () => {
				release();
				resolve(null);
			});
		});
	}

	positionsLocation(id) {
		const entry = this.positionEntry(id);
		if (!entry) {
			throw new Error(`No position database with id ${id}`);
		}
		return this.positionFile(entry);
	}

	tree(positionsId, fen, channel) {
		return this.askPositions('fast', positionsId, 'tree', { fen }, channel);
	}

	games(positionsId, fen, sort, ascending, page, size, channel) {
		return this.askPositions('fast', positionsId, 'games', { fen, sort, ascending, page, size }, channel);
	}

	game(databaseId, gameId, channel) {
		return this.ask('fast', databaseId, 'game', { gameId }, channel);
	}

	players(databaseId, q, limit, channel) {
		return this.ask('heavy', databaseId, 'players', { q, limit }, channel);
	}

	opponent(databaseId, scope, channel) {
		return this.ask('fast', databaseId, 'opponent', scope, channel);
	}

	opponentGames(databaseId, scope, channel) {
		return this.ask('heavy', databaseId, 'opponentGames', scope, channel);
	}

	opponentTree(databaseId, scope, channel) {
		const positions = this.positionsFor(databaseId);
		const search = this.entry(databaseId);
		const usable =
			positions &&
			positions.ready === true &&
			!this.building.has(positions.id) &&
			(positions.upTo ?? 0) >= (search?.topId ?? Infinity);
		if (usable) {
			return this.ask('fast', databaseId, 'opponentTree', scope, channel, this.positionFile(positions));
		}
		return this.ask('heavy', databaseId, 'opponentTree', scope, channel);
	}

	search(databaseId, criteria, channel) {
		return this.ask('heavy', databaseId, 'search', criteria, channel);
	}

	askPositions(lane, positionsId, method, args, channel) {
		const entry = this.positionEntry(positionsId);
		if (!entry) {
			throw new Error(`No position database with id ${positionsId}`);
		}
		if (entry.ready !== true) {
			throw new Error('Those positions are still being counted.');
		}
		return this.ask(lane, entry.databaseId, method, args, channel, this.positionFile(entry));
	}

	async ask(lane, databaseId, method, args, channel, positions = null) {
		const index = this.readable(databaseId);
		try {
			return await this.queries.request(lane, index, method, args, channel ?? null, positions);
		} catch (error) {
			if (error.code === 'TIMEOUT' && this.preparing.has(databaseId)) {
				error.message =
					'This database is still being prepared for fast searches (Local resources shows how far). ' +
					'Try again when that finishes.';
			}
			throw error;
		}
	}

	async remove(id) {
		const entry = this.entry(id);
		if (!entry) {
			return false;
		}
		if (this.copying.has(id)) {
			throw new Error('Wait for the copy of this database to finish.');
		}
		const positions = this.positionsFor(id);
		if (positions) {
			await this.dropPositions(positions.id, { strip: false });
		}
		this.cancel(id);
		await this.stopPreparing(id);
		await this.close(id);
		this.drop(id);
		this.emit('db.changed', {});
		return true;
	}

	async exportTo(id, target) {
		const entry = this.entry(id);
		if (!entry) {
			throw new Error(`No database with id ${id}`);
		}
		if (entry.ready !== true || entry.version !== INDEX_VERSION || this.building.has(id)) {
			throw new Error('Only a database that is fully indexed can be exported.');
		}
		if (this.preparing.has(id) || !prepared(entry)) {
			throw new Error('This database is still being prepared for fast searches. Export it when that finishes.');
		}
		if (this.copying.has(id)) {
			throw new Error('This database is already being copied.');
		}
		this.notWhileCounting(id);
		if (samePath(target, entry.index)) {
			throw new Error('Choose another place for the export.');
		}

		this.copying.add(id);
		this.keepAwake();
		const part = `${target}.part`;
		this.log(id, `export to ${target}`);
		try {
			await this.close(id);
			checkpoint(entry.index);
			const bytes = fs.statSync(entry.index).size;
			roomFor(path.dirname(target), bytes);
			await this.copy(id, 'exporting', entry.index, part, bytes);
			seal(part, entry.maxPly ?? DEFAULT_MAX_PLY);
			fs.renameSync(part, target);
			this.log(id, `exported, ${(bytes / 1e9).toFixed(2)} GB`);
			return target;
		} catch (error) {
			removeGroup(part);
			this.log(id, `export failed: ${error.message}`);
			throw error;
		} finally {
			this.copying.delete(id);
			this.progress.delete(id);
			this.keepAwake();
			this.emit('db.changed', {});
		}
	}

	// Listed while it copies; removed if the file is not a whole, current export.
	async importFrom(file) {
		const bytes = fs.statSync(file).size;
		fs.mkdirSync(this.directory, { recursive: true });
		roomFor(this.directory, bytes);

		const id = this.settings.takeDatabaseId();
		const name =
			path
				.basename(file)
				.replace(/\.ppdb$/i, '')
				.trim() || `Database ${id}`;
		const taken = new Set(this.settings.value.databases.map((entry) => path.basename(entry.index).toLowerCase()));
		const index = path.join(this.directory, this.fileNameFor({ id, name, index: '' }, taken));
		const part = `${index}.part`;
		this.settings.update({
			databases: [
				...this.settings.value.databases,
				{
					id,
					name,
					sources: [],
					index,
					failure: null,
					games: 0,
					positions: 0,
					maxPly: DEFAULT_MAX_PLY,
					indexedSources: 0,
					version: INDEX_VERSION,
					ready: false,
					importing: true,
					updatedAt: new Date().toISOString(),
				},
			],
		});
		this.copying.add(id);
		this.keepAwake();
		this.log(id, `import from ${file}`);
		this.emit('db.changed', {});

		try {
			await this.copy(id, 'importing', file, part, bytes);
			const found = opened(part);
			fs.renameSync(part, index);
			const { combined, upTo, ...kept } = found;
			this.write(id, {
				...kept,
				indexedSources: found.sources.length,
				ready: true,
				importing: false,
				updatedAt: new Date().toISOString(),
			});
			if (combined) {
				const positionsId = this.settings.takeDatabaseId();
				this.settings.update({
					positionDatabases: [
						...this.positionEntries(),
						{
							id: positionsId,
							databaseId: id,
							index,
							combined: true,
							ready: true,
							upTo,
							positions: found.positions,
							maxPly: found.maxPly,
							version: POSITIONS_VERSION,
							failure: null,
							updatedAt: new Date().toISOString(),
						},
					],
				});
			}
			this.log(id, `imported: ${found.games} games${combined ? `, ${found.positions} positions` : ''}`);
			return card(this.entry(id));
		} catch (error) {
			removeGroup(part);
			this.log(id, `import failed: ${error.message}${error.detail ? ` (${error.detail})` : ''}`);
			this.settings.update({ databases: this.settings.value.databases.filter((entry) => entry.id !== id) });
			throw error;
		} finally {
			this.copying.delete(id);
			this.progress.delete(id);
			this.keepAwake();
			this.emit('db.changed', {});
		}
	}

	async copy(id, stage, from, to, total) {
		const estimate = new Estimate();
		const report = (done) => this.showProgress(id, estimate, stage, done, total);
		report(0);
		let done = 0;
		let shown = 0;
		const source = fs.createReadStream(from, { highWaterMark: 4 << 20 });
		source.on('data', (chunk) => {
			done += chunk.length;
			if (done - shown >= total / 100) {
				shown = done;
				report(done);
			}
		});
		await pipeline(source, fs.createWriteStream(to));
		if (done !== total) {
			throw new Error('The file changed while it was being copied. Try again.');
		}
		report(total);
	}

	closeAll() {
		this.queries.close();
		for (const id of [...this.building.keys()]) {
			this.cancel(id);
		}
		for (const worker of this.preparing.values()) {
			void worker.terminate();
		}
		this.preparing.clear();
		this.keepAwake();
	}

	async close(id) {
		const entry = this.entry(id);
		const positions = entry ? this.positionsFor(id) : this.positionEntry(id);
		if (entry) {
			await this.queries.release(entry.index);
		}
		if (positions) {
			await this.queries.release(this.positionFile(positions));
		}
	}

	location(id) {
		const entry = this.entry(id);
		if (!entry) {
			throw new Error(`No database with id ${id}`);
		}
		return entry.index;
	}

	entry(id) {
		return this.settings.value.databases.find((database) => database.id === id) ?? null;
	}

	readable(id) {
		const entry = this.entry(id);
		if (!entry) {
			throw new Error(`No database with id ${id}`);
		}
		if (!entry.ready) {
			throw new Error('That database is still being indexed.');
		}
		if (entry.version !== INDEX_VERSION) {
			throw new Error('That database was indexed by an older version. Rebuild it from Local resources.');
		}
		return entry.index;
	}

	log(id, text) {
		appendLog(path.join(this.directory, 'indexing.log'), `${new Date().toISOString()} #${id} ${text}`);
	}

	write(id, patch) {
		this.settings.update({
			databases: this.settings.value.databases.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry)),
		});
	}

	drop(id) {
		const entry = this.entry(id);
		this.log(id, 'removed, with its index');
		if (entry) {
			for (const suffix of ['', '-wal', '-shm']) {
				fs.rmSync(`${entry.index}${suffix}`, { force: true });
			}
		}
		this.settings.update({ databases: this.settings.value.databases.filter((database) => database.id !== id) });
	}

	sweep() {
		const kept = new Set(
			[...this.settings.value.databases, ...this.positionEntries()].map((entry) =>
				path.resolve(entry.index).toLowerCase(),
			),
		);
		for (const folder of [this.directory, ...this.oldFolders]) {
			let names;
			try {
				names = fs.readdirSync(folder);
			} catch {
				continue;
			}
			for (const name of names) {
				const owner = /^(.+\.sqlite)-(wal|shm)$/.exec(name)?.[1];
				if (!owner || names.includes(owner) || kept.has(path.resolve(folder, owner).toLowerCase())) {
					continue;
				}
				try {
					fs.rmSync(path.join(folder, name), { force: true });
				} catch {
					// In use or locked: left for the next start.
				}
			}
		}
		for (const old of this.oldFolders) {
			try {
				// Only when empty: anything else in it is not ours to delete.
				fs.rmdirSync(old);
			} catch {
				// Not empty, or not there.
			}
		}
	}
}

function checkpoint(index) {
	const db = new DatabaseSync(index);
	try {
		db.exec('PRAGMA busy_timeout = 5000');
		if (db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy) {
			throw new Error('This database is busy. Try again in a moment.');
		}
	} finally {
		db.close();
	}
}

// An export: one file, marked, with only PGN names (their folders mean nothing elsewhere).
function seal(file, maxPly) {
	const db = new DatabaseSync(file);
	try {
		db.exec('PRAGMA journal_mode = DELETE');
		const set = db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)');
		set.run('export', EXPORT_FORMAT);
		set.run('indexVersion', INDEX_VERSION);
		set.run('maxPly', maxPly);
		const rename = db.prepare('UPDATE source SET path = ? WHERE id = ?');
		for (const row of db.prepare('SELECT id, path FROM source').all()) {
			rename.run(path.win32.basename(row.path), row.id);
		}
	} finally {
		db.close();
	}
}

class ImportError extends Error {
	constructor(message, code = 'FAILED', detail = null) {
		super(message);
		this.code = code;
		this.detail = detail;
	}
}

const NOT_AN_EXPORT = 'This file is not a database exported from PremovedPrep.';
const INCOMPLETE = 'This file is not a whole export. Export the database again and import the new file.';

function opened(file) {
	let db;
	try {
		db = new DatabaseSync(file);
	} catch {
		throw new ImportError(NOT_AN_EXPORT);
	}
	try {
		let layout;
		try {
			layout = db.prepare('PRAGMA user_version').get().user_version;
		} catch {
			throw new ImportError(NOT_AN_EXPORT);
		}
		if (!['game', 'source', 'meta'].every((table) => tableIn(db, table)) || metaIn(db, 'export') === null) {
			throw new ImportError(NOT_AN_EXPORT);
		}
		const version = metaIn(db, 'indexVersion');
		if (metaIn(db, 'export') > EXPORT_FORMAT || version > INDEX_VERSION || layout > LAYOUT) {
			throw new ImportError(
				'This database was exported by a newer version of PremovedPrep. Update the app, then import it again.',
				'NEWER_VERSION',
			);
		}
		if (version !== INDEX_VERSION || layout !== LAYOUT) {
			throw new ImportError(
				'This database was exported by an older version of PremovedPrep. Export it again from the latest version.',
			);
		}
		const pages = db.prepare('PRAGMA page_count').get().page_count * db.prepare('PRAGMA page_size').get().page_size;
		if (fs.statSync(file).size < pages || !isPrepared(db)) {
			throw new ImportError(INCOMPLETE);
		}
		const rows = db.prepare('SELECT id, path, bytes, done FROM source ORDER BY id').all();
		if (rows.some((row, at) => row.id !== at + 1 || row.done !== 1)) {
			throw new ImportError(INCOMPLETE);
		}
		const games = db.prepare('SELECT COUNT(*) AS n FROM game').get().n;
		const topId = db.prepare('SELECT MAX(id) AS top FROM game').get().top ?? 0;
		const combined = tableIn(db, 'bucket') && tableIn(db, 'pos_00');
		const positions = combined ? db.prepare('SELECT COALESCE(SUM(positions), 0) AS n FROM bucket').get().n : 0;
		const upTo = combined ? (metaIn(db, 'gamesUpTo') ?? topId) : 0;
		if (combined && metaIn(db, 'gamesUpTo') === null) {
			db.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('gamesUpTo', ?)`).run(upTo);
		}
		const maxPly = Number(metaIn(db, 'maxPly') ?? DEFAULT_MAX_PLY);
		db.exec('PRAGMA journal_mode = WAL');
		return {
			sources: rows.map((row) => ({ path: row.path, bytes: row.bytes })),
			games,
			topId,
			positions,
			maxPly,
			combined,
			upTo,
		};
	} catch (error) {
		if (error instanceof ImportError) {
			throw error;
		}
		// SQLite's own complaints (not a database, malformed): the file is not one this can use.
		throw new ImportError(NOT_AN_EXPORT, 'FAILED', String(error?.message ?? error).split('\n')[0]);
	} finally {
		db.close();
	}
}

function tableIn(db, name) {
	return db.prepare(`SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) !== undefined;
}

function metaIn(db, key) {
	return db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value ?? null;
}

// Refuses before copying, rather than filling the disk part way.
function roomFor(directory, bytes) {
	let free;
	try {
		const disk = fs.statfsSync(directory);
		free = disk.bavail * disk.bsize;
	} catch {
		return;
	}
	if (free < bytes * 1.05 + 100e6) {
		throw new Error(
			`Not enough free space: the copy needs ${(bytes / 1e9).toFixed(1)} GB, the disk has ${(free / 1e9).toFixed(1)} GB.`,
		);
	}
}

function roomToIndex(directory, bytes) {
	const free = freeBytes(directory);
	if (free !== null && free < bytes) {
		throw new Error(
			`Not enough free space: indexing needs about ${gigabytes(bytes)} GB, the disk has ${gigabytes(free)} GB free.`,
		);
	}
}

function freeBytes(directory) {
	try {
		fs.mkdirSync(directory, { recursive: true });
		const disk = fs.statfsSync(directory);
		return disk.bavail * disk.bsize;
	} catch {
		return null;
	}
}

function tightSpace(file, expected, current) {
	const free = freeBytes(path.dirname(file));
	const needed = Math.max(0, expected - current);
	if (free === null || needed === 0 || free >= needed * TIGHT) {
		return null;
	}
	return { needed: Math.round(needed), free };
}

function gigabytes(bytes) {
	return (bytes / 1e9).toFixed(bytes < 10e9 ? 1 : 0);
}

function pgnBytes(entry) {
	return sourcesOf(entry).reduce((sum, source) => sum + (Number(source.bytes) || 0), 0);
}

function removeGroup(file) {
	for (const suffix of ['', '-wal', '-shm', '-journal']) {
		try {
			fs.rmSync(`${file}${suffix}`, { force: true });
		} catch {
			// Locked: left behind, and harmless.
		}
	}
}

function samePath(a, b) {
	const one = path.resolve(a ?? '');
	const two = path.resolve(b ?? '');
	return process.platform === 'win32' ? one.toLowerCase() === two.toLowerCase() : one === two;
}

function sourcesOf(entry) {
	if (Array.isArray(entry.sources) && entry.sources.length > 0) {
		return entry.sources;
	}
	return entry.path ? [{ path: entry.path, bytes: entry.bytes ?? 0 }] : [];
}

function describe(index) {
	try {
		const bytes = fs.statSync(index).size;
		return `index ${(bytes / 1e9).toFixed(2)} GB`;
	} catch {
		return 'no index file';
	}
}

function freeSpace(directory) {
	try {
		fs.mkdirSync(directory, { recursive: true });
		const disk = fs.statfsSync(directory);
		return `${((disk.bavail * disk.bsize) / 1e9).toFixed(1)} GB free`;
	} catch {
		return 'free space unknown';
	}
}

function indexedGames(entry) {
	if (!entry || !fs.existsSync(entry.index)) {
		return 0;
	}
	try {
		const db = new DatabaseSync(entry.index, { readOnly: true });
		const any = db.prepare('SELECT 1 AS found FROM game LIMIT 1').get() !== undefined;
		db.close();
		return any ? 1 : 0;
	} catch {
		return 0;
	}
}

// Unreadable too: a broken index is for the next indexing run to report.
function prepared(entry) {
	try {
		const db = new DatabaseSync(entry.index, { readOnly: true });
		try {
			return isPrepared(db);
		} finally {
			db.close();
		}
	} catch {
		return true;
	}
}

function diskSize(index) {
	let bytes = 0;
	for (const suffix of ['', '-wal']) {
		try {
			bytes += fs.statSync(`${index}${suffix}`).size;
		} catch {
			// Not there yet, or already gone.
		}
	}
	return bytes;
}

function card(entry) {
	const sources = sourcesOf(entry);
	return {
		id: entry.id,
		name: entry.name,
		path: sources[0]?.path ?? '',
		games: entry.games,
		positions: entry.positions,
		maxPly: entry.maxPly,
		location: entry.index,
		bytes: diskSize(entry.index),
		pgnBytes: pgnBytes(entry),
		ready: entry.ready === true && entry.version === INDEX_VERSION,
		stale: entry.ready === true && entry.version !== INDEX_VERSION,
		paused: entry.ready !== true && entry.version === INDEX_VERSION && fs.existsSync(entry.index),
		failure: entry.ready === true ? null : (entry.failure ?? null),
		updatedAt: entry.updatedAt,
	};
}

// One readable line for the page; the full message and stack stay in indexing.log.
function reasonFor(error) {
	const message = String(error?.message ?? error ?? '');
	if (/Cannot find module/i.test(message)) {
		return 'A file the application needs is missing. Reinstalling the application should fix this.';
	}
	if (/^Indexing stopped\.?$/.test(message)) {
		return 'The indexing process ended unexpectedly. Details are in indexing.log.';
	}
	return message.split('\n')[0].trim() || 'Indexing failed. Details are in indexing.log.';
}

module.exports = { Databases, DEFAULT_MAX_PLY };
