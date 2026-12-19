#!/usr/bin/env node
import { copyFile, mkdir, readdir, writeFile } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TARGET = join(ROOT, 'public', 'board');
const SOURCE = 'https://raw.githubusercontent.com/lichess-org/lila/master/public/images/board';

// lila licenses public/images/board under AGPL-3.0-or-later (COPYING.md).
const BOARDS = ['wood.jpg', 'maple.jpg'];

// CI verifies the build without deploying it, so it skips the artwork.
if (process.env.PREMOVEDPREP_SKIP_ASSETS === '1') {
	console.log('fetch-lichess-boards: PREMOVEDPREP_SKIP_ASSETS=1, nothing fetched.');
	process.exit(0);
}

async function present() {
	try {
		return await readdir(TARGET);
	} catch {
		return [];
	}
}

async function main() {
	await mkdir(TARGET, { recursive: true });
	const existing = await present();
	let missing = 0;

	for (const file of BOARDS) {
		if (existing.includes(file)) {
			console.log(`present    ${file}`);
			continue;
		}
		try {
			const response = await fetch(`${SOURCE}/${file}`);
			if (!response.ok) {
				missing++;
				console.log(`failed     ${file} (${response.status})`);
				continue;
			}
			await writeFile(join(TARGET, file), Buffer.from(await response.arrayBuffer()));
			console.log(`downloaded ${file}`);
		} catch (error) {
			missing++;
			console.log(`failed     ${file} (${error instanceof Error ? error.message : error})`);
		}
	}

	if (!existing.includes('LICENSE.txt')) {
		await copyFile(join(ROOT, 'LICENSE'), join(TARGET, 'LICENSE.txt'));
		console.log('written    LICENSE.txt');
	}

	if (missing > 0) {
		console.warn('Some textures are missing. Those boards fall back to their flat colours.');
	}
	console.log('Board artwork: the lila authors and pirouetti, AGPL-3.0-or-later. See THIRD-PARTY.md.');
}

main().catch((error) => {
	console.error(`fetch-lichess-boards: ${error instanceof Error ? error.message : error}`);
	process.exit(0);
});
