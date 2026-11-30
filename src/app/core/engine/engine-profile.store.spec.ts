import { beforeEach, describe, expect, it } from 'vitest';
import { EngineProfileStore } from './engine-profile.store';

const STRONG = { searchSeconds: Infinity, multiPv: 2, threads: 7, hashMb: 1024 };

describe('EngineProfileStore', () => {
	beforeEach(() => localStorage.clear());

	it('starts with Full strength, which leaves the settings as they are', () => {
		const store = new EngineProfileStore();
		expect(store.profile()).toBe('full');
		expect(store.apply(STRONG)).toEqual(STRONG);
		expect(store.stopsAfter()).toBeNull();
	});

	it('Battery saver lowers threads, hash and search time, never raises them', () => {
		const store = new EngineProfileStore();
		store.set('saver');
		expect(store.apply(STRONG)).toEqual({ searchSeconds: 30, multiPv: 2, threads: 2, hashMb: 64 });
		const small = { searchSeconds: 5, multiPv: 1, threads: 1, hashMb: 16 };
		expect(store.apply(small)).toEqual(small);
		expect(store.stopsAfter()).toBe(30);
	});

	it('keeps the choice for the next start', () => {
		new EngineProfileStore().set('saver');
		expect(new EngineProfileStore().profile()).toBe('saver');
	});
});
