import { readFile } from 'node:fs/promises';
import { runPush } from './push.js';

/** Entry point for `pnpm intake:push`. See push.ts for the flags and exit codes. */
const code = await runPush(process.argv.slice(2), {
  // A partner's machine has no Aptura env: the CLI reads only its own two variables and INIT_CWD.
  // eslint-disable-next-line no-restricted-properties
  env: process.env,
  cwd: process.cwd(),
  readFile: (path) => readFile(path, 'utf8'),
  fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(30_000) }),
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
});
process.exitCode = code;
