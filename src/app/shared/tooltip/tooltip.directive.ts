import { Directive, ElementRef, HostListener, OnDestroy, inject, input } from '@angular/core';

@Directive({
	selector: '[appTooltip]',
	standalone: true,
})
export class TooltipDirective implements OnDestroy {
	readonly appTooltip = input<string | null | undefined>();

	private readonly host = inject(ElementRef<HTMLElement>).nativeElement as HTMLElement;
	private node: HTMLDivElement | null = null;
	private autoHide: ReturnType<typeof setTimeout> | null = null;

	// On touch, long-press stands in for hover, so the tooltip hides on its own.
	@HostListener('contextmenu', ['$event'])
	showUntilTimeout(event?: Event): void {
		if (matchMedia('(hover: none)').matches) {
			event?.preventDefault();
		}
		this.hide();
		this.show();
		if (!this.node) return;
		this.autoHide = setTimeout(() => this.hide(), 2500);
	}

	@HostListener('mouseenter')
	@HostListener('focus')
	show(): void {
		if (this.autoHide) return;
		const text = this.appTooltip()?.trim();
		if (!text) return;
		this.hide();

		const rect = this.host.getBoundingClientRect();
		const node = document.createElement('div');
		node.className = 'app-tooltip';
		node.textContent = text;
		document.body.appendChild(node);
		this.node = node;

		const margin = 8;
		const half = node.offsetWidth / 2;
		const centre = rect.left + rect.width / 2;
		node.style.left = `${Math.max(margin + half, Math.min(centre, window.innerWidth - margin - half))}px`;
		if (rect.top - 8 - node.offsetHeight < margin) {
			node.style.top = `${rect.bottom + 8}px`;
			node.style.transform = 'translate(-50%, 0)';
		} else {
			node.style.top = `${rect.top - 8}px`;
		}
	}

	@HostListener('mouseleave')
	@HostListener('blur')
	@HostListener('click')
	leave(): void {
		if (this.autoHide) return;
		this.hide();
	}

	hide(): void {
		if (this.autoHide) {
			clearTimeout(this.autoHide);
			this.autoHide = null;
		}
		this.node?.remove();
		this.node = null;
	}

	ngOnDestroy(): void {
		this.hide();
	}
}
