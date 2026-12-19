import { Injectable, computed, signal } from '@angular/core';
import { readDeviceCapabilities, recommendedHashMb, recommendedThreads } from './engine-capabilities';
import { DEFAULT_ENGINE_ID, engineById } from './engine-catalogue';
import type { EngineSettings } from '../../features/analysis-board/state/engine.store';

/** Starting engine settings per profile; a board can still change its own. */
export type EngineProfile = 'full' | 'saver';

const SAVER = { threads: 2, hashMb: 64, searchSeconds: 30 } as const;

// The mobile app patches this to 'saver'.
const DEFAULT_PROFILE: EngineProfile = 'full';

const KEY = 'premovedprep.engineProfile';

export interface ProfileValues {
	readonly threads: number;
	readonly hashMb: number;
	readonly searchSeconds: number;
}

@Injectable({ providedIn: 'root' })
export class EngineProfileStore {
	private readonly _profile = signal<EngineProfile>(readProfile());

	readonly profile = this._profile.asReadonly();

	readonly values = computed<ProfileValues>(() => {
		const capabilities = readDeviceCapabilities();
		const engine = engineById(DEFAULT_ENGINE_ID);
		const full = {
			threads: recommendedThreads(capabilities, engine),
			hashMb: recommendedHashMb(capabilities, engine),
			searchSeconds: Infinity,
		};
		return this._profile() === 'saver' ? limit(full) : full;
	});

	readonly stopsAfter = computed(() => {
		const seconds = this.values().searchSeconds;
		return Number.isFinite(seconds) ? seconds : null;
	});

	set(profile: EngineProfile): void {
		this._profile.set(profile);
		try {
			localStorage.setItem(KEY, profile);
		} catch {
			// Storage unavailable: kept until the app closes.
		}
	}

	apply(settings: EngineSettings): EngineSettings {
		return this._profile() === 'saver' ? { ...settings, ...limit(settings) } : settings;
	}
}

function limit(values: ProfileValues): ProfileValues {
	return {
		threads: Math.min(values.threads, SAVER.threads),
		hashMb: Math.min(values.hashMb, SAVER.hashMb),
		searchSeconds: Math.min(values.searchSeconds, SAVER.searchSeconds),
	};
}

function readProfile(): EngineProfile {
	try {
		const stored = localStorage.getItem(KEY);
		return stored === 'full' || stored === 'saver' ? stored : DEFAULT_PROFILE;
	} catch {
		return DEFAULT_PROFILE;
	}
}
