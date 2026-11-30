import { ChangeDetectionStrategy, Component, HostListener, computed, inject, signal } from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { BoardThemeService } from '../../core/board/board-theme.service';
import { BOARD_THEMES, BoardTheme } from '../../core/board/board-themes';
import { pieceSetFor } from '../../core/board/piece-sets';
import { ViewportService } from '../../core/layout/viewport.service';
import { CloudStorageService } from '../../core/services/cloud-storage.service';
import { ConfirmService } from '../../core/services/confirm.service';
import { ARROW_PALETTE, ARROW_SLOTS, MoveDestStyle } from '../../core/models/preferences.model';
import { AuthService } from '../../core/services/auth.service';
import { PreferencesStore } from '../../core/services/preferences.store';
import { ThemeName, ThemeService } from '../../core/services/theme.service';
import { MoveSoundService } from '../../core/sound/move-sound.service';
import { SettingsPreviewComponent } from './settings-preview.component';
import { RecoveryCodeComponent } from './recovery-code.component';
import { environment } from '../../../environments/environment';
import { PREMOVED } from '../../core/config/premoved';

@Component({
	selector: 'app-settings-page',
	standalone: true,
	imports: [NgTemplateOutlet, RouterLink, SettingsPreviewComponent, RecoveryCodeComponent],
	templateUrl: './settings-page.component.html',
	styleUrl: './settings-page.component.scss',
	changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SettingsPageComponent {
	// The links at the end of the page: the only place for contact and the source code.
	readonly contactEmail = environment.contactEmail;
	readonly sourceCodeUrl = environment.sourceCodeUrl;
	readonly supportUrl = environment.supportUrl;
	// The account itself (username, password, sessions, deletion) and the Terms: on premoved.com.
	readonly premoved = PREMOVED;

	readonly auth = inject(AuthService);

	// The date only; the recovery code itself is never held here, since nothing stores it.
	private readonly vaultUpdatedAt = signal<string | null>(null);

	readonly recoveryCodeCreated = computed(() => {
		const at = this.vaultUpdatedAt();
		return at === null ? 'Not created yet' : `Created ${formatDay(at)}`;
	});

	readonly theme = inject(ThemeService);
	readonly prefs = inject(PreferencesStore);
	private readonly boardTheme = inject(BoardThemeService);
	private readonly sounds = inject(MoveSoundService);
	private readonly route = inject(ActivatedRoute);
	private readonly confirmDialog = inject(ConfirmService);
	readonly viewport = inject(ViewportService);

	readonly boardThemes = BOARD_THEMES.map((board) => ({ ...board, swatch: boardSwatch(board) }));
	readonly arrowSlots = ARROW_SLOTS;
	readonly palette = ARROW_PALETTE;

	readonly pieceSets = computed(() => this.boardTheme.installedPieceSets().map(pieceSetFor));

	readonly soundInstalled = this.sounds.available;

	private readonly cloud = inject(CloudStorageService);
	readonly storage = this.cloud.usage;

	readonly storagePercent = computed(() => Math.min(100, this.cloud.percent()));

	readonly storageLevel = computed(() => {
		if (this.cloud.overQuota()) return 'full';
		return this.cloud.percent() >= 75 ? 'high' : 'normal';
	});

	constructor() {
		this.route.fragment.pipe(takeUntilDestroyed()).subscribe((fragment) => this.scrollTo(fragment));
		this.refreshStorage();
		this.refreshRecoveryCodeDate();
	}

	@HostListener('window:focus')
	refreshStorage(): void {
		if (!this.auth.isLoggedIn()) return;
		this.cloud.refresh();
	}

	formatBytes(bytes: number): string {
		if (bytes < 1024) return `${bytes} B`;
		if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;

		const megabytes = bytes / (1024 * 1024);
		return `${megabytes >= 10 ? Math.round(megabytes) : parseFloat(megabytes.toFixed(2))} MB`;
	}

	setTheme(theme: ThemeName): void {
		this.theme.set(theme);
	}

	choosePieceSet(id: string): void {
		this.prefs.update('pieceSet', id);
	}

	chooseBoardTheme(id: string): void {
		this.prefs.update('boardTheme', id);
	}

	setCoordinates(shown: boolean): void {
		this.prefs.update('coordinates', shown);
	}

	setMoveDests(style: MoveDestStyle): void {
		this.prefs.update('moveDests', style);
	}

	setArrowsSeparately(separate: boolean): void {
		this.prefs.update('arrowsSeparately', separate);
	}

	setSound(on: boolean): void {
		this.prefs.update('sound', on);
		if (on) {
			this.sounds.prime();
		}
	}

	chooseArrowColor(slot: number, colour: string): void {
		const next = this.prefs.arrowColors().map((existing, index) => (index === slot ? colour : existing));
		this.prefs.update('arrowColors', next);
	}

	resetBoard(): void {
		this.prefs.resetToDefaults();
	}

	saveBoard(): void {
		this.prefs.save();
	}

	// Leaving with unsaved board choices: save them, or go back to the last saved ones. Cross or Escape stays.
	async confirmDiscardOrSave(): Promise<boolean> {
		if (!this.prefs.dirty()) return true;

		const answer = await this.confirmDialog.askOrDismiss('You have unsaved preferences.', {
			confirmLabel: 'Save changes',
			cancelLabel: 'Discard changes',
		});
		if (answer === 'dismiss') return false;
		if (answer === 'confirm') this.prefs.save();
		else this.prefs.discard();
		return true;
	}

	private scrollTo(fragment: string | null): void {
		const target = fragment ?? 'account';

		setTimeout(() => {
			document.getElementById(target)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
		});
	}

	private refreshRecoveryCodeDate(): void {
		this.auth.vaultSummary().subscribe({
			next: (vault) => this.vaultUpdatedAt.set(vault.updatedAt ?? vault.createdAt),
			// A nicety; failing to show the date isn't worth surfacing as an error.
			error: () => this.vaultUpdatedAt.set(null),
		});
	}
}

// Every board swatch is the same crop of a whole board: the texture itself, or the flat colours drawn as
// an 8x8 board, so both kinds show the same number of squares.
function boardSwatch(board: BoardTheme): string {
	if (board.image) {
		return `url(${board.image})`;
	}
	let dark = '';
	for (let row = 0; row < 8; row++) {
		for (let col = (row + 1) % 2; col < 8; col += 2) {
			dark += `M${col} ${row}h1v1h-1z`;
		}
	}
	const svg =
		`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8" shape-rendering="crispEdges">` +
		`<rect width="8" height="8" fill="${board.light}"/><path d="${dark}" fill="${board.dark}"/></svg>`;
	return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

function formatDay(iso: string): string {
	const at = new Date(iso);
	return Number.isNaN(at.getTime())
		? 'recently'
		: at.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}
