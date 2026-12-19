export type AuthProtocol = 'PASSWORD' | 'SECRET';

export interface Prelogin {
	readonly protocol: AuthProtocol;
	/** Parsed by parseKdf; never trusted. */
	readonly kdf: string;
}

export interface VaultMaterial {
	readonly keyId: string;
	readonly kdf: string;
	readonly passwordWrap: string;
	readonly recoveryWrap: string;
}

export interface VaultView extends VaultMaterial {
	readonly createdAt: string | null;
	readonly updatedAt: string | null;
	readonly acknowledgedAt: string | null;
}

// No password wrap: a reset link holder must have nothing to attack offline.
export interface ResetVaultView {
	readonly keyId: string;
	readonly kdf: string;
	readonly recoveryWrap: string;
}

export type RecoverableVault = Pick<ResetVaultView, 'keyId' | 'kdf' | 'recoveryWrap'>;

export type UnlockableVault = Pick<VaultMaterial, 'keyId' | 'passwordWrap'>;

// A return type, so the caller cannot quietly drop the recovery code.
export interface NewVault {
	readonly material: VaultMaterial;
	readonly authSecret: string;
	readonly recoveryCode: string;
}
