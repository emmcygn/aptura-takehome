import type { Env } from '@aptura/config';
import type { Db } from '@aptura/db';
import { runReset } from '@aptura/db/reset';
import { getDemoCvContents } from '@aptura/db/seed';
import { S3BlobStore, type BlobStore } from '@aptura/ports';
import { pathToFileURL } from 'node:url';
import { runDemoHooks } from './core/demo-hooks.js';
import { storeDemoContractPdfs } from './core/files/demo-contract-pdfs.js';
import { bindDemoHooks, validateModuleHooks } from './core/module-hooks.js';
import { materializeDemoCv } from './modules/experts/cv-service.js';

export async function materializeLocalDemo(db: Db, env: Env, createBlob: () => BlobStore) {
  if (env.NODE_ENV === 'production') throw new Error('Reset is disabled in production');
  const hooks = bindDemoHooks(db, () => getDemoCvContents(db));
  const ports = { blob: createBlob() };
  await runDemoHooks(db, hooks, (cv) => materializeDemoCv({ db, env, ports }, cv));
  await storeDemoContractPdfs({ db, env, blob: ports.blob });
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runReset(
    (db, env) => materializeLocalDemo(db, env, () => new S3BlobStore(env)),
    validateModuleHooks,
  );
}
