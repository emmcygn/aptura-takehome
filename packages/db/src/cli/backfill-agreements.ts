import { backfillSeedAgreements } from '../seed.js';
import { runDbCommand } from './run-command.js';

await runDbCommand('backfill:agreements', async (db) => {
  const { added, experts } = await backfillSeedAgreements(db);
  return `db:backfill:agreements: added ${added} agreements${
    experts.length > 0 ? ` (${experts.join(', ')})` : ''
  }`;
});
