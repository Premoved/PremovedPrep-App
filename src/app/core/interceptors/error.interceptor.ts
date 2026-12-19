import { HttpErrorResponse, HttpEventType, HttpInterceptorFn } from '@angular/common/http';
import { inject } from '@angular/core';
import { catchError, tap, throwError } from 'rxjs';
import { ConnectivityService } from '../browser/connectivity.service';

// NotificationService matches this text to attach a sign-in action.
export const SIGN_IN_REQUIRED = 'You need to be signed in to continue.';

export const LAST_RESORT = 'Something went wrong. Please try again.';

export const NO_CONNECTION = 'No internet connection. Check your connection and try again.';
const NOT_REACHED = 'PremovedPrep could not be reached. Check your connection and try again.';
const SERVER_DOWN = 'PremovedPrep cannot be reached right now. Please try again in a few minutes.';

export class ApiError extends Error {
	constructor(
		message: string,
		readonly status: number,
		readonly problem?: Readonly<Record<string, unknown>>,
	) {
		super(message);
		this.name = 'ApiError';
	}
}

export const errorInterceptor: HttpInterceptorFn = (req, next) => {
	const connectivity = inject(ConnectivityService);
	return next(req).pipe(
		tap((event) => {
			if (event.type === HttpEventType.Response) {
				connectivity.reachedServer();
			}
		}),
		catchError((err: unknown) => {
			// The desktop proxy's 502 for an unreachable API counts as offline (status 0).
			const unreachable = unreachableBy(err);
			const status = unreachable !== null ? 0 : err instanceof HttpErrorResponse ? err.status : 0;
			if (unreachable === 'network' || (status === 0 && offline())) {
				connectivity.lostConnection();
			} else if (status > 0) {
				connectivity.reachedServer();
			}
			return throwError(() => new ApiError(describe(err, unreachable), status, problemOf(err)));
		}),
	);
};

type Unreachable = 'network' | 'server';

const UNREACHABLE_HEADER = 'X-PremovedPrep-Unreachable';

function unreachableBy(err: unknown): Unreachable | null {
	if (!(err instanceof HttpErrorResponse) || err.status !== 502) {
		return null;
	}
	const reason = err.headers?.get(UNREACHABLE_HEADER);
	return reason === 'network' || reason === 'server' ? reason : null;
}

function problemOf(err: unknown): Readonly<Record<string, unknown>> | undefined {
	if (!(err instanceof HttpErrorResponse)) {
		return undefined;
	}
	const body: unknown = err.error;
	return body !== null && typeof body === 'object' ? (body as Record<string, unknown>) : undefined;
}

function describe(err: unknown, unreachable: Unreachable | null): string {
	if (!(err instanceof HttpErrorResponse)) {
		return LAST_RESORT;
	}
	if (unreachable === 'network' || (unreachable === 'server' && offline())) {
		return NO_CONNECTION;
	}
	if (unreachable === 'server') {
		return NOT_REACHED;
	}

	const detail = readDetail(err);
	if (detail) {
		return detail;
	}

	switch (err.status) {
		case 0:
			return offline() ? NO_CONNECTION : NOT_REACHED;
		case 400:
			return 'Please check what you entered and try again.';
		case 401:
			return SIGN_IN_REQUIRED;
		case 403:
			return 'You do not have access to that.';
		case 404:
			return 'That could not be found.';
		case 408:
			return 'That took too long. Please try again.';
		case 409:
			return 'That conflicts with something already there.';
		case 413:
			return 'That file is too large.';
		case 422:
			return 'Please check what you entered and try again.';
		case 429:
			return 'Too many attempts. Please wait a moment and try again.';
		// Cloudflare 520-530 and our proxy's 502/504: the server is down, the request was fine.
		case 502:
		case 504:
			return SERVER_DOWN;
		case 503:
			return 'PremovedPrep is busy right now. Please try again in a moment.';
		case 507:
			return 'There is no room to save that right now.';
		default:
			if (err.status >= 520 && err.status <= 530) {
				return SERVER_DOWN;
			}
			if (err.status >= 500) {
				return 'PremovedPrep had a problem with that. Please try again in a moment.';
			}
			if (err.status >= 400) {
				return 'That request was refused. Please check what you entered and try again.';
			}
			return LAST_RESORT;
	}
}

// Reliable only for "offline": never false while a connection works.
function offline(): boolean {
	return typeof navigator !== 'undefined' && navigator.onLine === false;
}

// Only this API's problem+json wording; a plain-text body is never shown.
function readDetail(err: HttpErrorResponse): string | null {
	const body: unknown = err.error;
	if (!body || typeof body !== 'object') {
		return null;
	}
	const detail = (body as { detail?: unknown }).detail;
	if (typeof detail !== 'string') {
		return null;
	}
	const text = detail.trim();
	return text.length > 0 && text.length < 300 ? text : null;
}
