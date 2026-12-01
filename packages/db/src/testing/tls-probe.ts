import { createDb } from '../client.js';

// Run by tls.test.ts in its own process. Prints the code of the error that
// connecting to the URL in argv ends with, or CONNECTED.
const db = createDb(process.argv[2] ?? '', {
  max: 1,
  ...(process.argv[3] === 'watched' ? { wireTimeoutMs: 7_000 } : {}),
});
try {
  await db.$client`SELECT 1`;
  console.log('CONNECTED');
} catch (error) {
  console.log(error instanceof Error && 'code' in error ? String(error.code) : String(error));
}
process.exit(0);
