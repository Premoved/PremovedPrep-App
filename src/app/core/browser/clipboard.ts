export async function copyText(text: string): Promise<boolean> {
	if (!text) return false;

	try {
		if (navigator.clipboard?.writeText) {
			await navigator.clipboard.writeText(text);
			return true;
		}
	} catch {
		// Permission refused, or no clipboard API: the selection fallback below still works.
	}

	return copyBySelection(text);
}

function copyBySelection(text: string): boolean {
	const area = document.createElement('textarea');
	area.value = text;
	area.setAttribute('readonly', '');
	area.style.position = 'fixed';
	area.style.top = '0';
	area.style.left = '-9999px';
	area.style.fontSize = '16px';
	document.body.appendChild(area);

	const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
	const selection = document.getSelection();
	const previous = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;

	try {
		// The text field must have the focus: copy takes what is selected in the focused element.
		area.focus({ preventScroll: true });
		area.select();
		area.setSelectionRange(0, text.length);

		return document.execCommand('copy');
	} catch {
		return false;
	} finally {
		area.remove();
		focused?.focus({ preventScroll: true });
		if (previous) {
			selection?.removeAllRanges();
			selection?.addRange(previous);
		}
	}
}
