// Sandbox entrypoint for predicted-stocks-race-01 (program/v1, Node 22, standard library only).
// Copies PREDICTED.json from the repository root (/bot) to /output/PREDICTED.json byte-identically.
// Live trading runs externally via node/bot.mjs; this sandbox runs offline with env_secrets: false.

import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(OUTPUT_DIR, { recursive: true });
try {
  copyFileSync(join(BOT_DIR, 'PREDICTED.json'), join(OUTPUT_DIR, 'PREDICTED.json'));
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${BOT_DIR}: ${(err as Error).message}`);
  process.exit(1);
}
