import { randomBytes } from './base64url';

// Crockford's base32: no I, L, O (confused with 1, 0) and no U (avoids words).
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

const CONFUSABLE: Readonly<Record<string, string>> = { I: '1', L: '1', O: '0', U: 'V' };

const LENGTH = 26;

const GROUP = 5;

export function newRecoveryCode(): string {
	const bytes = randomBytes(LENGTH);
	let code = '';
	for (let i = 0; i < LENGTH; i++) {
		// Masking to 5 bits is uniform for 32 symbols; a modulo would bias other sizes.
		code += ALPHABET[bytes[i] & 0x1f];
	}
	return group(code);
}

// Null for a non-code, so the screen says so before a slow key derivation.
export function readRecoveryCode(typed: string): string | null {
	const stripped = typed
		.toUpperCase()
		.replace(/[\s-]/g, '')
		.split('')
		.map((character) => CONFUSABLE[character] ?? character)
		.join('');

	if (stripped.length !== LENGTH) {
		return null;
	}
	for (const character of stripped) {
		if (!ALPHABET.includes(character)) {
			return null;
		}
	}
	return stripped;
}

export function group(code: string): string {
	return (code.match(new RegExp(`.{1,${GROUP}}`, 'g')) ?? []).join('-');
}
