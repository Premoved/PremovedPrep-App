import { Injector, runInInjectionContext } from '@angular/core';
import { Observable, of, throwError } from 'rxjs';
import { describe, expect, it } from 'vitest';
import { AgentError } from '../../../core/agent/agent.models';
import { LocalShelfService } from '../../../core/agent/local-shelf.service';
import { ApiError } from '../../../core/interceptors/error.interceptor';
import { ItemSummary } from '../../../core/models/collection.model';
import { CollectionApiService } from '../../../core/services/collection-api.service';
import { ConfirmAnswer, ConfirmService } from '../../../core/services/confirm.service';
import { EntryVersionStore } from './entry-version.store';

interface Fakes {
	readonly cloudSaves: (string | null | undefined)[];
	readonly localSaves: (string | undefined)[];
	reloads: number;
	questions: number;
}

function setUp(options: {
	cloud?: (base: string | null | undefined) => Observable<ItemSummary>;
	local?: (expected: string | undefined) => Promise<boolean>;
	answer?: ConfirmAnswer;
}): { store: EntryVersionStore; fakes: Fakes } {
	const fakes: Fakes = { cloudSaves: [], localSaves: [], reloads: 0, questions: 0 };
	const injector = Injector.create({
		providers: [
			{
				provide: CollectionApiService,
				useValue: {
					updateItem: (_id: number, _pgn: string, _type: unknown, base?: string | null) => {
						fakes.cloudSaves.push(base);
						return options.cloud ? options.cloud(base) : of(item('v2'));
					},
				},
			},
			{
				provide: LocalShelfService,
				useValue: {
					replaceEntry: (_id: string, _pgn: string, expected?: string) => {
						fakes.localSaves.push(expected);
						return options.local ? options.local(expected) : Promise.resolve(true);
					},
					entry: () => Promise.resolve({ pgn: 'saved text' }),
				},
			},
			{
				provide: ConfirmService,
				useValue: {
					askOrDismiss: () => {
						fakes.questions++;
						return Promise.resolve(options.answer ?? 'dismiss');
					},
				},
			},
		],
	});
	const store = runInInjectionContext(injector, () => new EntryVersionStore());
	store.reload = async () => {
		fakes.reloads++;
	};
	return { store, fakes };
}

function item(updatedAt: string): ItemSummary {
	return { id: 7, updatedAt } as ItemSummary;
}

const conflict = () => throwError(() => new ApiError('changed', 409));

describe('EntryVersionStore.saveCloud', () => {
	it('saves over the version it was opened at and moves to the new one', async () => {
		const { store, fakes } = setUp({});
		store.base.set('v1');
		expect((await store.saveCloud(7, 'pgn'))?.updatedAt).toBe('v2');
		expect(fakes.cloudSaves).toEqual(['v1']);
		expect(store.base()).toBe('v2');
		expect(fakes.questions).toBe(0);
	});

	it('overwrites without a version once the user says so', async () => {
		const { store, fakes } = setUp({ cloud: (base) => (base ? conflict() : of(item('v3'))), answer: 'confirm' });
		store.base.set('v1');
		expect((await store.saveCloud(7, 'pgn'))?.updatedAt).toBe('v3');
		expect(fakes.cloudSaves).toEqual(['v1', null]);
		expect(store.base()).toBe('v3');
		expect(fakes.reloads).toBe(0);
	});

	it('reloads instead of saving when the user keeps the other version', async () => {
		const { store, fakes } = setUp({ cloud: conflict, answer: 'cancel' });
		store.base.set('v1');
		expect(await store.saveCloud(7, 'pgn')).toBeNull();
		expect(fakes.cloudSaves).toEqual(['v1']);
		expect(fakes.reloads).toBe(1);
	});

	it('neither saves nor reloads when the question is dismissed', async () => {
		const { store, fakes } = setUp({ cloud: conflict, answer: 'dismiss' });
		store.base.set('v1');
		expect(await store.saveCloud(7, 'pgn')).toBeNull();
		expect(fakes.reloads).toBe(0);
		expect(store.base()).toBe('v1');
	});

	it('leaves other errors to the caller', async () => {
		const { store, fakes } = setUp({ cloud: () => throwError(() => new ApiError('full', 507)) });
		await expect(store.saveCloud(7, 'pgn')).rejects.toBeInstanceOf(ApiError);
		expect(fakes.questions).toBe(0);
	});
});

describe('EntryVersionStore.saveLocal', () => {
	it('sends the text it was opened with and keeps the saved text', async () => {
		const { store, fakes } = setUp({});
		store.base.set('opened text');
		expect(await store.saveLocal('c#0', 'pgn')).toBe(true);
		expect(fakes.localSaves).toEqual(['opened text']);
		expect(store.base()).toBe('saved text');
	});

	it('overwrites a file changed elsewhere once the user says so', async () => {
		const { store, fakes } = setUp({
			local: (expected) => (expected ? Promise.reject(new AgentError('CONFLICT', 'changed')) : Promise.resolve(true)),
			answer: 'confirm',
		});
		store.base.set('opened text');
		expect(await store.saveLocal('c#0', 'pgn')).toBe(true);
		expect(fakes.localSaves).toEqual(['opened text', undefined]);
	});

	it('reloads when the user keeps the file as it is', async () => {
		const { store, fakes } = setUp({
			local: () => Promise.reject(new AgentError('CONFLICT', 'changed')),
			answer: 'cancel',
		});
		store.base.set('opened text');
		expect(await store.saveLocal('c#0', 'pgn')).toBe(false);
		expect(fakes.reloads).toBe(1);
	});
});
