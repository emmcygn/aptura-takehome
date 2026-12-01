import { runReset } from '@aptura/db/reset';
import { getDemoCvContents } from '@aptura/db/seed';
import { S3BlobStore } from '@aptura/ports';
import { materializeDemoCv } from './modules/experts/cv-service.js';

await runReset(async (db, env) => {
  const ports = { blob: new S3BlobStore(env) };
  for (const cv of await getDemoCvContents(db)) await materializeDemoCv({ db, env, ports }, cv);
});
