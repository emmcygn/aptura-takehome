// Tests only: lets the CV thread run from TypeScript source (see `extract.ts`).
//
// `--import tsx` doesn't work here. In a worker thread, tsx only adds its hooks on
// Node 22.22.3 and later, so on Node 22.22.2 (our `.nvmrc`) the thread can't find
// `./limits.js` and exits before it's ready. Its API adds them on any version.
import { register } from 'tsx/esm/api';

register();
