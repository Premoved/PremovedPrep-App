import { Observable } from 'rxjs';
import { AdvancedReport } from '../models/report.model';
import { ReportAnswer, ReportInput, buildReport } from './report-build';

/** In a Web Worker so the page responds; in place where workers are unavailable (tests). */
export function buildReportOffThread(input: ReportInput): Observable<AdvancedReport> {
	return new Observable<AdvancedReport>((subscriber) => {
		const inPlace = (): void => {
			try {
				subscriber.next(buildReport(input));
				subscriber.complete();
			} catch (error) {
				subscriber.error(error);
			}
		};

		if (typeof Worker === 'undefined') {
			inPlace();
			return undefined;
		}

		let worker: Worker;
		try {
			worker = new Worker(new URL('./report.worker', import.meta.url), { type: 'module' });
		} catch {
			inPlace();
			return undefined;
		}

		worker.onmessage = ({ data }: MessageEvent<ReportAnswer>) => {
			worker.terminate();
			if (data.ok) {
				subscriber.next(data.report);
				subscriber.complete();
			} else {
				subscriber.error(new Error(data.message));
			}
		};
		// Only a worker that failed to start: build errors arrive as messages.
		worker.onerror = (event) => {
			event.preventDefault();
			worker.terminate();
			inPlace();
		};

		try {
			worker.postMessage(input);
		} catch {
			worker.terminate();
			inPlace();
			return undefined;
		}

		return () => worker.terminate();
	});
}
