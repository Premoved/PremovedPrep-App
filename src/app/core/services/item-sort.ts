import { ItemSortKey, ItemSummary, ItemType, TYPE_SORT_STATES } from '../models/collection.model';

const TYPE_RANK: Readonly<Record<ItemSortKey, Partial<Record<ItemType, number>>>> = {
	TYPE: { STUDY: 1, GAME: 2, MAIN_LINE: 1, MODEL_GAME: 2 },
	TYPE_STUDY_FIRST: { STUDY: 1, GAME: 2, MAIN_LINE: 1, MODEL_GAME: 2 },
	TYPE_GAME_FIRST: { GAME: 1, STUDY: 2, MAIN_LINE: 1, MODEL_GAME: 2 },
	MANUAL: {},
	WHITE: {},
	BLACK: {},
	WHITE_ELO: {},
	BLACK_ELO: {},
	RESULT: {},
	ANNOTATOR: {},
	ECO: {},
	MOVES: {},
	EVENT: {},
	DATE: {},
	UPDATED: {},
};

export function defaultsAscending(sort: ItemSortKey): boolean {
	switch (sort) {
		case 'MANUAL':
		case 'TYPE':
		case 'TYPE_STUDY_FIRST':
		case 'TYPE_GAME_FIRST':
		case 'WHITE':
		case 'BLACK':
		case 'ANNOTATOR':
		case 'ECO':
		case 'EVENT':
			return true;
		default:
			return false;
	}
}

export type SortableFields = Pick<
	ItemSummary,
	| 'itemType'
	| 'sortOrder'
	| 'annotator'
	| 'white'
	| 'whiteElo'
	| 'black'
	| 'blackElo'
	| 'result'
	| 'eco'
	| 'plyCount'
	| 'event'
	| 'date'
	| 'updatedAt'
>;

export function compareItems<T extends ItemSummary>(items: readonly T[], sort: ItemSortKey, ascending?: boolean): T[] {
	return sortByKey(
		items,
		sort,
		ascending,
		(item) => item,
		(left, right) => left.id - right.id,
	);
}

export function sortByKey<T>(
	items: readonly T[],
	sort: ItemSortKey,
	ascending: boolean | undefined,
	fields: (item: T) => SortableFields,
	tie: (left: T, right: T) => number,
): T[] {
	const direction = (ascending ?? defaultsAscending(sort)) ? 1 : -1;

	return [...items].sort((left, right) => {
		const a = keyOf(fields(left), sort);
		const b = keyOf(fields(right), sort);

		// NULLS LAST in both directions.
		if (a === null && b === null) {
			return tie(left, right);
		}
		if (a === null) {
			return 1;
		}
		if (b === null) {
			return -1;
		}

		const ordered =
			typeof a === 'number' && typeof b === 'number'
				? a - b
				: String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });

		return ordered !== 0 ? ordered * direction : tie(left, right);
	});
}

export function isTypeSort(key: ItemSortKey): boolean {
	return key === 'TYPE' || key === 'TYPE_STUDY_FIRST' || key === 'TYPE_GAME_FIRST';
}

export function typeSequence(key: ItemSortKey, present: ReadonlySet<ItemType>): readonly ItemType[] {
	return (TYPE_SORT_STATES[key] ?? []).filter((type) => present.has(type));
}

function keyOf(item: SortableFields, sort: ItemSortKey): string | number | null {
	switch (sort) {
		case 'MANUAL':
			return item.sortOrder;

		case 'TYPE':
		case 'TYPE_STUDY_FIRST':
		case 'TYPE_GAME_FIRST':
			return TYPE_RANK[sort][item.itemType] ?? null;

		case 'WHITE':
			return lower(item.white);
		case 'BLACK':
			return lower(item.black);

		case 'WHITE_ELO':
			return item.whiteElo;
		case 'BLACK_ELO':
			return item.blackElo;

		case 'RESULT':
			return resultRank(item.result);

		case 'ANNOTATOR':
			return lower(item.annotator);
		case 'ECO':
			return item.eco;

		case 'MOVES':
			return item.plyCount === 0 ? null : item.plyCount;

		case 'EVENT':
			return lower(item.event);
		case 'DATE':
			return item.date;
		case 'UPDATED':
			return item.updatedAt;
	}
}

function resultRank(token: string | null): number | null {
	switch (token) {
		case '1-0':
			return 1;
		case '1/2-1/2':
			return 0;
		case '0-1':
			return -1;
		default:
			return null;
	}
}

function lower(value: string | null): string | null {
	return value === null || value.trim().length === 0 ? null : value.toLowerCase();
}
