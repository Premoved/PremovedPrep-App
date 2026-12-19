'use strict';

// Time left of a database run, from its speed; counting follows reading when positions are indexed.

const PAUSE_MS = 3 * 60_000;
const WINDOW_MS = 20 * 60_000;
// Too early for a speed to mean much: nothing is shown before this much is timed.
const SETTLE_MS = 45_000;
const BLEND_MS = 3 * 60_000;
// Seconds of counting per index byte, until this computer has measured its own.
const DEFAULT_COUNT_SECONDS_PER_BYTE = 150 / 1e9;
// About one position per 12 bytes of PGN, to guess how many buckets a small addition reaches.
const PGN_BYTES_PER_POSITION = 12;
const BUCKETS = 256;

class Estimate {
	constructor(countSecondsPerByte, { counting = true, perUnit = 1 / PGN_BYTES_PER_POSITION } = {}) {
		this.counting = counting;
		this.perUnit = perUnit;
		this.known = countSecondsPerByte > 0;
		this.countRate = this.known ? countSecondsPerByte : DEFAULT_COUNT_SECONDS_PER_BYTE;
		this.stage = null;
		this.samples = [];
		this.active = 0;
		this.work = 0;
		this.lastAt = null;
		this.lastDone = 0;
		this.read = null;
		this.count = null;
	}

	update(stage, done, total, indexBytes, at = Date.now()) {
		if (stage !== this.stage) {
			this.stage = stage;
			this.samples = [];
			this.active = 0;
			this.work = 0;
			this.lastAt = null;
		}
		if (this.lastAt !== null) {
			const gap = at - this.lastAt;
			// Across a pause, neither the time nor the work just before it counts.
			if (gap > 0 && gap <= PAUSE_MS) {
				this.active += gap;
				this.work += Math.max(0, done - this.lastDone);
			}
		}
		this.lastAt = at;
		this.lastDone = done;
		this.samples.push({ active: this.active, work: this.work });
		while (this.samples.length > 2 && this.active - this.samples[1].active >= WINDOW_MS) {
			this.samples.shift();
		}

		if (stage === 'reading') {
			this.read ??= { done, indexBytes };
			return { secondsLeft: this.readingLeft(done, total, indexBytes) };
		}
		if (stage === 'counting') {
			this.count ??= { done, total, indexBytes };
			this.count.last = done;
			this.count.active = this.active;
			return { secondsLeft: this.countingLeft(done, total, indexBytes) };
		}
		return { secondsLeft: this.active >= SETTLE_MS ? this.stepLeft(done, total) : null };
	}

	speed() {
		const first = this.samples[0];
		const last = this.samples[this.samples.length - 1];
		const span = last.active - first.active;
		if (span < 15_000 || last.work <= first.work) {
			return null;
		}
		return ((last.work - first.work) * 1000) / span;
	}

	stepLeft(done, total) {
		const speed = this.speed();
		return speed === null ? null : Math.max(0, total - done) / speed;
	}

	readingLeft(done, total, indexBytes) {
		if (this.active < SETTLE_MS) {
			return null;
		}
		const reading = this.stepLeft(done, total);
		const read = done - this.read.done;
		if (reading === null || read <= 0) {
			return null;
		}
		if (!this.counting) {
			return reading;
		}
		const growth = Math.max(0, indexBytes - this.read.indexBytes) / read;
		const finalBytes = indexBytes + growth * Math.max(0, total - done);
		const positions = (total - this.read.done) * this.perUnit;
		const reached = 1 - Math.exp(-positions / BUCKETS);
		return reading + this.countRate * finalBytes * reached;
	}

	countingLeft(done, total, indexBytes) {
		const share = total > 0 ? Math.max(0, total - done) / total : 0;
		const remembered = this.countRate * indexBytes * share;
		const measured = this.stepLeft(done, total);
		if (measured === null) {
			return remembered;
		}
		const weight = Math.min(1, this.active / BLEND_MS);
		return weight * measured + (1 - weight) * remembered;
	}

	countSecondsPerByte() {
		const count = this.count;
		if (!count || count.total <= 0 || count.indexBytes <= 0) {
			return null;
		}
		const share = (count.last - count.done) / count.total;
		if (share < 0.25 || count.active < 30_000) {
			return null;
		}
		const measured = count.active / 1000 / (count.indexBytes * share);
		return this.known ? (measured + this.countRate) / 2 : measured;
	}
}

module.exports = { Estimate };
