import { Injectable, computed, signal } from '@angular/core';
import { readDeviceCapabilities, recommendedHashMb, recommendedThreads } from './engine-capabilities';
import { DEFAULT_ENGINE_ID, engineById } from './engine-catalogue';
import type { EngineSettings } from '../../features/analysis-board/state/engine.store';

/**
 * The values a board's engine starts with: Full strength takes what the device can give (the recommended
 * threads and hash, searching until stopped), Battery saver less. They are only where a board starts: its
 * engine settings still change them.
 */
export type EngineProfile = 'full' | 'saver';

const SAVER = { threads: 2, hashMb: 64, searchSeconds: 30 } as const;

// The desktop app starts with Full strength; the mobile app changes this to 'saver' (PremovedPrep-mobile).
const DEFAULT_PROFILE: EngineProfile = 'full';

const KEY = 'premovedprep.engineProfile';

export interface ProfileValues {
	readonly threads: number;
	readonly hashMb: number;
	/** Infinity: until stopped. */
	readonly searchSeconds: number;
}

@Injectable({ providedIn: 'root' })
export class EngineProfileStore {
	private readonly _profile = signal<EngineProfile>(readProfile());

	readonly profile = this._profile.asReadonly();

	/** What the chosen profile gives a board on this device, alone (a second board shares them). */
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

	/** Seconds a search stops after, or null: until stopped. */
	readonly stopsAfter = computed(() => {
		const seconds = this.values().searchSeconds;
		return Number.isFinite(seconds) ? seconds : null;
	});

	set(profile: EngineProfile): void {
		this._profile.set(profile);
		try {
			localStorage.setItem(KEY, profile);
		} catch {
			// Storage unavailable: the choice holds until the app closes.
		}
	}

	/** The settings a board starts with, under the chosen profile. */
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
