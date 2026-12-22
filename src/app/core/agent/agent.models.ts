import { CollectionKind, ItemType, RepertoireColor } from '../models/collection.model';

export type AgentState =
	'idle' | 'unlinked' | 'searching' | 'offline' | 'unpaired' | 'connecting' | 'connected' | 'refused';

export interface AgentHello {
	readonly agent: string;
	readonly version: string;
	readonly protocol: number;
	readonly paired: boolean;
	readonly bridge: string;
}

export interface AgentSession {
	readonly protocol: number;
	readonly agent: string;
	readonly username: string;
	readonly keyId: number;
	readonly keyLabel: string;
	readonly engineSessions: readonly EngineSessionHandle[];
}

export interface EngineSessionHandle {
	readonly sessionId: string;
	readonly engineId: number;
	readonly engineName: string;
}

export interface LocalDatabaseCard {
	readonly id: number;
	readonly name: string;
	readonly path: string;
	readonly games: number;
	readonly positions: number;
	readonly maxPly: number;
	readonly location: string;
	readonly bytes: number;
	readonly pgnBytes?: number;
	readonly ready: boolean;
	readonly stale: boolean;
	readonly paused: boolean;
	readonly failure?: string | null;
	readonly updatedAt: string;
	readonly running?: boolean;
	// Kept in the bridge so a page opened later still sees it.
	readonly progress?: Omit<LocalIndexProgress, 'databaseId'> | null;
}

export interface LocalPositionsCard {
	readonly id: number;
	readonly databaseId: number;
	readonly name: string;
	readonly location: string;
	/** Inside the search database's file (indexed before the split): no size of its own. */
	readonly combined: boolean;
	readonly bytes: number | null;
	readonly positions: number;
	readonly newGames: number;
	/** The games were read again: Update recounts from the start. */
	readonly outdated: boolean;
	readonly ready: boolean;
	readonly paused: boolean;
	readonly failure: string | null;
	readonly running: boolean;
	readonly progress: Omit<LocalIndexProgress, 'databaseId'> | null;
	readonly updatedAt: string;
}

export interface LocalPositionsCandidate {
	readonly databaseId: number;
	readonly name: string;
	readonly needed: number;
	readonly available: boolean;
}

export interface LocalPositionsCandidates {
	readonly free: number | null;
	readonly databases: readonly LocalPositionsCandidate[];
}

export interface LocalIndexFailure {
	readonly databaseId: number;
	// Null only from a shell older than the page.
	readonly name: string | null;
	readonly message: string;
}

export interface LocalIndexProgress {
	readonly databaseId: number;
	readonly stage: 'reading' | 'converting' | 'counting' | 'preparing' | 'compacting' | 'exporting' | 'importing';
	readonly done: number;
	readonly total: number;
	// Seconds left as of `at` (ms since epoch); null until there is enough data.
	readonly secondsLeft?: number | null;
	readonly at?: number;
	readonly space?: { readonly needed: number; readonly free: number } | null;
}

export interface LocalEngineCard {
	readonly id: number;
	readonly name: string;
	readonly reportedName: string | null;
	readonly author: string | null;
	readonly threads: boolean;
	readonly maxThreads: number | null;
	readonly maxHashMb: number | null;
	readonly multiPv: boolean;
	readonly bundled: boolean;
}

export interface BackupLocation {
	readonly parent: string;
	readonly root: string;
	readonly library: string;
	readonly white: string;
	readonly black: string;
	readonly exists: boolean;
}

export interface LocalFolderCollection {
	readonly id: string;
	readonly kind: 'LIBRARY' | 'REPERTOIRE';
	readonly color: 'w' | 'b' | null;
	readonly name: string;
	readonly relativePath: string;
	readonly itemCount: number;
	readonly truncated: boolean;
	readonly bytes: number;
	readonly updatedAt: string;
	readonly cloudId: number | null;
	readonly icon: string;
	readonly syncedDigest?: string | null;
	readonly sortOrder?: number | null;
}

export interface LocalFolderEntry {
	readonly id: string;
	readonly itemType: string;
	readonly white: string | null;
	readonly whiteElo: number | null;
	readonly black: string | null;
	readonly blackElo: number | null;
	readonly result: string | null;
	readonly event: string | null;
	readonly date: string | null;
	readonly year: number | null;
	readonly annotator: string | null;
	readonly eco: string | null;
	readonly plyCount: number;
	readonly startFen: string | null;
	readonly updatedAt: string;
}

export interface LocalFolderEntryDetail extends LocalFolderEntry {
	readonly collectionId: string;
	readonly collectionName: string;
	readonly kind: CollectionKind;
	readonly color: RepertoireColor | null;
	readonly pgn: string;
}

export interface LocalOpenEntry {
	readonly id: string;
	readonly kind: CollectionKind;
	readonly color: RepertoireColor | null;
	readonly itemType: ItemType;
}

// SUPERSEDED: replaced by a newer request on the same channel. TIMEOUT: the shell's time limit.
// CONFLICT: the entry changed since the version the caller sent.
export type AgentErrorCode =
	| 'UNAUTHORIZED'
	| 'UNKNOWN_METHOD'
	| 'BAD_REQUEST'
	| 'NOT_FOUND'
	| 'FAILED'
	| 'SUPERSEDED'
	| 'TIMEOUT'
	| 'NEWER_VERSION'
	| 'CONFLICT';

export class AgentError extends Error {
	constructor(
		readonly code: AgentErrorCode,
		message: string,
	) {
		super(message);
		this.name = 'AgentError';
	}
}

export interface AgentKeySummary {
	readonly id: number;
	readonly label: string;
	readonly prefix: string;
	readonly createdAt: string;
	readonly lastSeenAt: string | null;
	readonly revokedAt: string | null;
}

export interface NewAgentKey {
	readonly id: number;
	readonly label: string;
	readonly key: string;
	readonly prefix: string;
}
