'use strict';

const fs = require('node:fs');
const path = require('node:path');

const FILE = 'local-resources.json';

const EMPTY = {
	storageParent: null,
	engines: [],
	databases: [],
	positionDatabases: [],
	nextEngineId: 1,
	nextDatabaseId: 1,
};

const RENAME_ATTEMPTS = 3;

const RENAME_RETRY_DELAY_MS = 50;

// EPERM/EBUSY: antivirus or cloud sync briefly locking the file. ENOENT: the source vanished.
const RETRYABLE_RENAME_CODES = new Set(['ENOENT', 'EPERM', 'EBUSY']);

function sleep(ms) {
	const until = Date.now() + ms;
	while (Date.now() < until) {
		// Busy wait: fs is synchronous here and the delay is tens of milliseconds.
	}
}

function renameWithRetries(from, to) {
	for (let attempt = 1; ; attempt += 1) {
		try {
			fs.renameSync(from, to);
			return;
		} catch (error) {
			if (attempt >= RENAME_ATTEMPTS || !RETRYABLE_RENAME_CODES.has(error.code)) {
				throw error;
			}
			sleep(RENAME_RETRY_DELAY_MS);
		}
	}
}

class Settings {
	constructor(directory) {
		this.path = path.join(directory, FILE);
		this.value = this.read();
	}

	read() {
		for (const file of [this.path, `${this.path}.previous`]) {
			try {
				const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
				return { ...EMPTY, ...parsed };
			} catch {
				// Missing or corrupt: fall back to defaults.
			}
		}
		return { ...EMPTY };
	}

	// Temp file, then rename: an interrupted write never leaves a half-written file.
	save() {
		fs.mkdirSync(path.dirname(this.path), { recursive: true });
		const next = `${this.path}.next`;
		const text = `${JSON.stringify(this.value, null, '\t')}\n`;
		fs.writeFileSync(next, text, 'utf8');
		try {
			fs.copyFileSync(this.path, `${this.path}.previous`);
		} catch {
			// Backup is best effort.
		}
		try {
			renameWithRetries(next, this.path);
		} catch (error) {
			// Not the target directly: a failing write could truncate good settings.
			const retry = `${this.path}.${Date.now()}.next`;
			fs.writeFileSync(retry, text, 'utf8');
			try {
				renameWithRetries(retry, this.path);
			} catch {
				fs.rmSync(retry, { force: true });
				fs.rmSync(next, { force: true });
				throw error;
			}
			fs.rmSync(next, { force: true });
		}
	}

	update(patch) {
		this.value = { ...this.value, ...patch };
		this.save();
		return this.value;
	}

	takeEngineId() {
		const id = this.value.nextEngineId;
		this.update({ nextEngineId: id + 1 });
		return id;
	}

	takeDatabaseId() {
		const id = this.value.nextDatabaseId;
		this.update({ nextDatabaseId: id + 1 });
		return id;
	}
}

module.exports = { Settings };
