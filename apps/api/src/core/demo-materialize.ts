import type { Env } from '@aptura/config';
import type { Db } from '@aptura/db';
import { getDemoCvContents } from '@aptura/db/seed';
import type { BlobStore } from '@aptura/ports';
import { materializeDemoCv } from '../modules/experts/cv-service.js';
import { runDemoHooks } from './demo-hooks.js';
import { demoAllowed } from './demo.js';
import { storeDemoContractPdfs } from './files/demo-contract-pdfs.js';
import { bindDemoHooks } from './module-hooks.js';

/** Saves the seeded CVs and contract PDFs. It has no side effects when imported. */
export async function materializeLocalDemo(db: Db, env: Env, createBlob: () => BlobStore) {
  if (!demoAllowed(env)) throw new Error('Reset is disabled in production');
  const hooks = bindDemoHooks(db, () => getDemoCvContents(db), env);
  const ports = { blob: createBlob() };
  await runDemoHooks(db, hooks, (cv) => materializeDemoCv({ db, env, ports }, cv));
  await storeDemoContractPdfs({ db, env, blob: ports.blob });
}
