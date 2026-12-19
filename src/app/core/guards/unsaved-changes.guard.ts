import { inject } from '@angular/core';
import { CanDeactivateFn } from '@angular/router';
import { TabsStore } from '../tabs/tabs.store';

// A shape, not the pages: the guard pulls no page into the initial bundle.
export interface ConfirmsUnsavedChanges {
	confirmDiscardOrSave(): Promise<boolean>;
}

export const unsavedChangesGuard: CanDeactivateFn<ConfirmsUnsavedChanges> = (component) => {
	if (inject(TabsStore).keepingCurrentPage) {
		return true;
	}
	return component?.confirmDiscardOrSave() ?? true;
};
