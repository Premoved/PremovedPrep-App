import { LocalShelfService } from '../../core/agent/local-shelf.service';
import { ClipboardContents } from '../../core/services/clipboard.store';
import { NotificationService } from '../../core/services/notification.service';

export function withoutTags(pgn: string, names: readonly string[]): string {
	const pattern = new RegExp(`^\\s*\\[\\s*(?:${names.join('|')})\\s+"(?:[^"\\\\]|\\\\.)*"\\s*\\]\\s*$`);
	return pgn
		.split(/\r?\n/)
		.filter((line) => !pattern.test(line))
		.join('\n');
}

/** Removes cut originals in one rewrite, only those unchanged since copied. */
export async function removeCutEntries(
	shelf: LocalShelfService,
	notify: NotificationService,
	from: NonNullable<ClipboardContents['from']>,
): Promise<void> {
	const total = from.entryIds.length;
	let left: number;
	try {
		left = (await shelf.removeEntries(from.entryIds, from.pgns)).skipped;
	} catch {
		left = total;
	}
	if (left > 0) {
		notify.error(
			`${left} of ${total} ${left === 1 ? 'entry' : 'entries'} pasted here could not be removed from the original ` +
				`collection, and now exist in both.`,
		);
	}
}
