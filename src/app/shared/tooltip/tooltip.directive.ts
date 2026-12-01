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

	// Long-press/right-click stand in for hover on touch devices, so the tooltip auto-hides on its own.
	@HostListener('contextmenu', ['$event'])
	showUntilTimeout(event?: Event): void {
		// Claims the press, so LongPressTooltipService does not add a second label.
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
		// Shown by a long press: the mouseenter and focus a first tap brings change nothing.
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

		// Centred above the element, but kept on screen: moved in from an edge, or below when there is no
		// room above.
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

	// A label shown by a long press stays its full time: lifting the finger does not close it.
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
