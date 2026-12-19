import { Injectable, signal } from '@angular/core';
import { environment } from '../../../environments/environment';

const RETRY_MS = 30_000;

/** Reachability as requests find it: navigator.onLine stays true on a network without internet. */
@Injectable({ providedIn: 'root' })
export class ConnectivityService {
	private readonly _offline = signal(typeof navigator !== 'undefined' && navigator.onLine === false);
	readonly offline = this._offline.asReadonly();

	private retry: ReturnType<typeof setInterval> | null = null;

	constructor() {
		if (typeof window === 'undefined') {
			return;
		}
		window.addEventListener('offline', () => this.lostConnection());
		window.addEventListener('online', () => void this.check());
		if (this._offline()) {
			this.watch();
		}
	}

	reachedServer(): void {
		if (this._offline()) {
			this._offline.set(false);
		}
		if (this.retry !== null) {
			clearInterval(this.retry);
			this.retry = null;
		}
	}

	lostConnection(): void {
		this._offline.set(true);
		this.watch();
	}

	private watch(): void {
		if (this.retry === null) {
			this.retry = setInterval(() => void this.check(), RETRY_MS);
		}
	}

	// fetch, not HttpClient: the interceptor reports here, and this must not report to itself.
	private async check(): Promise<void> {
		try {
			const response = await fetch(`${environment.apiBaseUrl}/app/stage`, { cache: 'no-store' });
			if (response.status === 502 && response.headers.get('X-PremovedPrep-Unreachable') === 'network') {
				this.lostConnection();
				return;
			}
			this.reachedServer();
		} catch {
			this.lostConnection();
		}
	}
}
