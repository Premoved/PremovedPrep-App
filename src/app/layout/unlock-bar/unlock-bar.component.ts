import { ChangeDetectionStrategy, Component, ElementRef, effect, inject, signal, viewChild } from '@angular/core';
import { RouterLink } from '@angular/router';
import { SessionService } from '../../core/auth/session.service';
import { UnlockPrompt } from '../../core/auth/unlock-prompt.service';
import { PasswordRevealDirective } from '../../shared/password-reveal/password-reveal.directive';

/**
 * Logged in to Premoved elsewhere (premoved.com, PremovedTactics), but not yet in this browser on this
 * site: the files are encrypted with the password, so it is asked once, here, without a new sign-in.
 */
@Component({
	selector: 'app-unlock-bar',
	standalone: true,
	imports: [RouterLink, PasswordRevealDirective],
	templateUrl: './unlock-bar.component.html',
	styleUrl: './unlock-bar.component.css',
	changeDetection: ChangeDetectionStrategy.OnPush,
})
export class UnlockBarComponent {
	readonly session = inject(SessionService);
	readonly prompt = inject(UnlockPrompt);

	readonly kind = signal<'password' | 'recovery'>('password');
	readonly secret = signal('');
	readonly busy = signal(false);
	readonly error = signal<string | null>(null);

	private readonly field = viewChild<ElementRef<HTMLInputElement>>('field');

	constructor() {
		// The field takes the focus as soon as it appears, and again when switching to the Recovery Code.
		effect(() => {
			this.kind();
			if (this.prompt.expanded()) {
				queueMicrotask(() => this.field()?.nativeElement.focus());
			}
		});
	}

	onInput(event: Event): void {
		this.secret.set((event.target as HTMLInputElement).value);
		this.error.set(null);
	}

	toggleKind(event: Event): void {
		event.preventDefault();
		this.kind.update((kind) => (kind === 'password' ? 'recovery' : 'password'));
		this.secret.set('');
		this.error.set(null);
	}

	async submit(event: Event): Promise<void> {
		event.preventDefault();
		if (!this.secret() || this.busy()) {
			return;
		}
		this.busy.set(true);
		this.error.set(null);
		try {
			await this.session.unlock(this.secret(), this.kind());
			this.prompt.expanded.set(false);
			this.secret.set('');
		} catch (error) {
			this.error.set(error instanceof Error ? error.message : 'Check your connection and try again.');
		} finally {
			this.busy.set(false);
		}
	}

	logout(event: Event): void {
		event.preventDefault();
		this.session.end().subscribe();
	}
}
