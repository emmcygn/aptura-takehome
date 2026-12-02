import type { Env } from '@aptura/config';
import type { Db } from '@aptura/db';
import { runReset } from '@aptura/db/reset';
import { S3BlobStore, type BlobStore } from '@aptura/ports';
import { pathToFileURL } from 'node:url';
import { materializeLocalDemo as materialize } from './core/demo-materialize.js';
import { validateModuleHooks } from './core/module-hooks.js';

/** Local reset only. Production, including the AWS demo, never resets. */
export async function materializeLocalDemo(db: Db, env: Env, createBlob: () => BlobStore) {
  if (env.NODE_ENV === 'production') throw new Error('Reset is disabled in production');
  await materialize(db, env, createBlob);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runReset(
    (db, env) => materializeLocalDemo(db, env, () => new S3BlobStore(env)),
    validateModuleHooks,
  );
}
