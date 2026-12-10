import { readFile } from 'node:fs/promises';
import { writeFileAtomic } from '../src/atomicWrite.js';
import { originalConfig } from './inputs/originalConfig.js';

// Reset config.test.json to its original state. This runs before every test
// file while other files read the config in parallel, so it only writes when
// the content differs, and atomically: a plain writeFile truncates first and a
// concurrent reader would see an empty file ("Unexpected end of JSON input").
const CONFIG_PATH = './test/inputs/config.test.json';
const expected = JSON.stringify(originalConfig, null, 2);
const current = await readFile(CONFIG_PATH, 'utf8').catch(() => undefined);
if (current !== expected) {
  await writeFileAtomic(CONFIG_PATH, expected);
}
