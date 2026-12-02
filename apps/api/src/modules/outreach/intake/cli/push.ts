import { isAbsolute, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { INTAKE_SOURCES, type IntakeSource } from '@aptura/db';
import { z } from 'zod';
import { reasonsFromIssues, type Reason } from '../candidate.js';
import { csvRecords } from '../csv-records.js';
import { MAX_BATCH_RECORDS, MAX_BODY_BYTES, sourceRecordId } from '../envelope.js';
import { evaluate } from '../evaluate.js';
import { adapterFor } from '../sources.js';
import { signedHeaders } from '../signature.js';

/*
 * `pnpm intake:push --source <source> --file <path.json|csv> [--url <api base>] [--dry-run]`
 *
 * Pushes a file of records through the signed intake route with a partner
 * key read from APTURA_INTAKE_KEY_ID and APTURA_INTAKE_KEY_SECRET. The secret
 * is never an argument and is never printed. The file is checked locally with
 * the gate's own adapter and schema first, then sent in chunks within the
 * gateway's limits (100 records, 256 kB), each signed on its own.
 *
 * Exit codes: 0 every record accepted or already there; 1 anything
 * quarantined, rejected or refused (or, with --dry-run, predicted so);
 * 2 a usage or file problem, and nothing was sent.
 */

export const EXIT = { ok: 0, rejected: 1, usage: 2 } as const;

export interface Io {
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
  readFile(path: string): Promise<string>;
  fetch(
    url: string,
    init: { method: 'POST'; headers: Record<string, string>; body: string },
  ): Promise<{
    status: number;
    json(): Promise<unknown>;
  }>;
  out(line: string): void;
  err(line: string): void;
  sleep(ms: number): Promise<void>;
}

export interface FileRecord {
  sourceRecordId: string;
  payload: unknown;
}

class UsageError extends Error {}

const USAGE =
  'Usage: pnpm intake:push --source <source> --file <path.json|csv> [--url <api base>] [--dry-run] [--wait <seconds>]';

/** A JSON file is the HTTP batch body (any length) or just its records array. */
const jsonFileSchema = z.union([
  z.strictObject({
    schemaVersion: z.literal(1),
    records: z.array(z.strictObject({ sourceRecordId, payload: z.unknown() })).min(1),
  }),
  z.array(z.strictObject({ sourceRecordId, payload: z.unknown() })).min(1),
]);

export function parseCli(argv: readonly string[]) {
  const args = argv[0] === '--' ? argv.slice(1) : [...argv];
  const { values } = parseArgs({
    args,
    options: {
      source: { type: 'string' },
      file: { type: 'string' },
      url: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      wait: { type: 'string', default: '30' },
      help: { type: 'boolean', default: false },
    },
    strict: true,
    allowPositionals: false,
  });
  if (values.help) throw new UsageError(USAGE);
  if (values.source === undefined || values.file === undefined) throw new UsageError(USAGE);
  if (!(INTAKE_SOURCES as readonly string[]).includes(values.source)) {
    throw new UsageError(
      `Unknown source "${values.source}". Sources: ${INTAKE_SOURCES.join(', ')}.`,
    );
  }
  const wait = Number(values.wait);
  if (!Number.isInteger(wait) || wait < 0 || wait > 600) {
    throw new UsageError('--wait takes whole seconds from 0 to 600.');
  }
  return {
    source: values.source as IntakeSource,
    file: values.file,
    url: values.url,
    dryRun: values['dry-run'],
    waitSeconds: wait,
  };
}

/** Reads the file into records, with every file-level problem as a reason. */
export function readRecords(
  source: IntakeSource,
  file: string,
  text: string,
): { ok: true; records: FileRecord[] } | { ok: false; reasons: Reason[] } {
  if (file.toLowerCase().endsWith('.csv')) {
    if (adapterFor(source).format !== 'csv') {
      return { ok: false, reasons: [{ code: 'payload_invalid', path: 'file.format' }] };
    }
    const rows = csvRecords(source, text, { maxRows: Number.POSITIVE_INFINITY });
    return rows.ok ? { ok: true, records: rows.rows } : rows;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, reasons: [{ code: 'payload_invalid', path: '(root)' }] };
  }
  const parsed = jsonFileSchema.safeParse(json);
  if (!parsed.success) return { ok: false, reasons: reasonsFromIssues(parsed.error.issues) };
  const records = Array.isArray(parsed.data) ? parsed.data : parsed.data.records;
  const seen = new Set<string>();
  for (const [index, record] of records.entries()) {
    if (seen.has(record.sourceRecordId)) {
      return {
        ok: false,
        reasons: [{ code: 'payload_invalid', path: `records.${index}.sourceRecordId` }],
      };
    }
    seen.add(record.sourceRecordId);
  }
  return { ok: true, records };
}

const bodyOf = (records: readonly FileRecord[]) => JSON.stringify({ schemaVersion: 1, records });

/**
 * Splits records into request bodies of at most 100 records and 256 kB. A
 * record too big for any request is reported instead of sent.
 */
export function chunk(
  records: readonly FileRecord[],
  limits = { records: MAX_BATCH_RECORDS, bytes: MAX_BODY_BYTES },
): { chunks: FileRecord[][]; tooLarge: string[] } {
  const chunks: FileRecord[][] = [];
  const tooLarge: string[] = [];
  let current: FileRecord[] = [];
  for (const record of records) {
    if (Buffer.byteLength(bodyOf([record])) > limits.bytes) {
      tooLarge.push(record.sourceRecordId);
      continue;
    }
    const next = [...current, record];
    if (next.length > limits.records || Buffer.byteLength(bodyOf(next)) > limits.bytes) {
      chunks.push(current);
      current = [record];
    } else {
      current = next;
    }
  }
  if (current.length > 0) chunks.push(current);
  return { chunks, tooLarge };
}

const reasonText = (reasons: readonly Reason[]) =>
  reasons.map((reason) => `${reason.code} at ${reason.path}`).join(', ');

function apiBase(url: string | undefined, env: Io['env']): string {
  const raw = url ?? env.APTURA_API_URL ?? 'http://localhost:4000';
  const parsed = URL.parse(raw);
  if (parsed === null || !['http:', 'https:'].includes(parsed.protocol)) {
    throw new UsageError('--url must be an http(s) address, e.g. http://localhost:4000.');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new UsageError('--url must not hold credentials.');
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  if (parsed.protocol === 'http:' && !local) {
    throw new UsageError('Use https for anything but localhost: the records are personal data.');
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

function readKey(env: Io['env']): { keyId: string; secret: string } {
  const keyId = env.APTURA_INTAKE_KEY_ID;
  const secret = env.APTURA_INTAKE_KEY_SECRET;
  if (!keyId || !secret) {
    throw new UsageError(
      'Set APTURA_INTAKE_KEY_ID and APTURA_INTAKE_KEY_SECRET in the environment.',
    );
  }
  if (!/^ik_[0-9a-f]{24}$/.test(keyId)) {
    throw new UsageError('APTURA_INTAKE_KEY_ID does not look like a key ID (ik_…).');
  }
  // Never echo the value, even when it is wrong.
  if (!/^iks_[A-Za-z0-9_-]{43}$/.test(secret)) {
    throw new UsageError('APTURA_INTAKE_KEY_SECRET does not look like a key secret (iks_…).');
  }
  return { keyId, secret };
}

type Counts = Record<'accepted' | 'quarantined' | 'duplicate' | 'rejected', number>;
const emptyCounts = (): Counts => ({ accepted: 0, quarantined: 0, duplicate: 0, rejected: 0 });

interface GateResult {
  sourceRecordId: string;
  status: 'queued' | 'imported' | 'quarantined' | 'rejected' | 'duplicate';
  reasons: Reason[];
}

function tally(counts: Counts, status: GateResult['status']) {
  if (status === 'queued' || status === 'imported') counts.accepted += 1;
  else counts[status] += 1;
}

function printCounts(io: Io, counts: Counts, merged: number | null, quarantined: GateResult[]) {
  io.out(`accepted     ${counts.accepted}`);
  io.out(`quarantined  ${counts.quarantined}`);
  for (const item of quarantined) io.out(`  ${item.sourceRecordId}: ${reasonText(item.reasons)}`);
  io.out(`duplicate    ${counts.duplicate}`);
  io.out(`rejected     ${counts.rejected}`);
  io.out(`merged       ${merged === null ? 'not checked' : merged}`);
}

/** Runs one push. Returns the exit code; never throws for expected problems. */
export async function runPush(argv: readonly string[], io: Io): Promise<number> {
  try {
    return await push(argv, io);
  } catch (error) {
    if (error instanceof UsageError) {
      io.err(error.message);
      return EXIT.usage;
    }
    // Network errors and the like: say what, never echo a header or the env.
    io.err(`Push failed: ${error instanceof Error ? error.message : 'unknown error'}`);
    return EXIT.rejected;
  }
}

async function push(argv: readonly string[], io: Io): Promise<number> {
  let options;
  try {
    options = parseCli(argv);
  } catch (error) {
    if (error instanceof UsageError) throw error;
    throw new UsageError(`${error instanceof Error ? error.message : 'Bad arguments.'}\n${USAGE}`);
  }
  const key = options.dryRun ? null : readKey(io.env);
  const base = options.dryRun ? null : apiBase(options.url, io.env);
  const path = isAbsolute(options.file)
    ? options.file
    : resolve(io.env.INIT_CWD ?? io.cwd, options.file);
  let text: string;
  try {
    text = await io.readFile(path);
  } catch {
    throw new UsageError(`Cannot read ${options.file}.`);
  }
  const read = readRecords(options.source, options.file, text);
  if (!read.ok) {
    io.err(`The file was refused, nothing was sent: ${reasonText(read.reasons)}`);
    return EXIT.usage;
  }
  const { chunks, tooLarge } = chunk(read.records);
  if (tooLarge.length > 0) {
    io.err(`Too large for one request, nothing was sent: ${tooLarge.join(', ')}`);
    return EXIT.usage;
  }

  // The gate's own checks, locally: what each record would become.
  const receivedAt = new Date().toISOString();
  const predicted = read.records.map((record) => {
    const evaluation = evaluate({
      source: options.source,
      schemaVersion: 1,
      receivedAt,
      ...record,
    });
    return {
      sourceRecordId: record.sourceRecordId,
      status: evaluation.status,
      reasons: evaluation.status === 'queued' ? [] : evaluation.reasons,
    } satisfies GateResult;
  });
  io.out(
    `${options.source}: ${read.records.length} records in ${chunks.length} request${chunks.length === 1 ? '' : 's'}`,
  );

  if (options.dryRun) {
    const counts = emptyCounts();
    for (const item of predicted) tally(counts, item.status);
    io.out('Dry run: checked locally, nothing sent. Duplicates and merges need the server.');
    printCounts(
      io,
      counts,
      null,
      predicted.filter((item) => item.status === 'quarantined'),
    );
    return counts.quarantined + counts.rejected > 0 ? EXIT.rejected : EXIT.ok;
  }

  const locallyBad = predicted.filter((item) => item.status !== 'queued').length;
  if (locallyBad > 0) {
    io.out(`${locallyBad} record(s) fail the local check; sending anyway so ops can fix them.`);
  }

  const counts = emptyCounts();
  const results: GateResult[] = [];
  let refused = false;
  for (const [index, records] of chunks.entries()) {
    const body = bodyOf(records);
    const response = await io.fetch(`${base}/api/intake/v1/${options.source}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...signedHeaders(key!, body) },
      body,
    });
    const reply = (await response.json().catch(() => ({}))) as {
      results?: GateResult[];
      error?: { reason?: string };
      reasons?: Reason[];
    };
    const label = `Request ${index + 1}/${chunks.length}`;
    if (response.status === 202 && Array.isArray(reply.results)) {
      for (const result of reply.results) {
        tally(counts, result.status);
        results.push(result);
      }
      continue;
    }
    refused = true;
    const reason = reply.error?.reason ?? `http_${response.status}`;
    io.err(
      `${label} refused (${response.status} ${reason})${reply.reasons ? `: ${reasonText(reply.reasons)}` : ''}`,
    );
    // A bad key, a rate limit or a server problem won't fix itself on the next chunk.
    // Records already sent are kept; rerunning the same file is safe (duplicates are no-ops).
    if (response.status !== 400) {
      io.err(`Stopped after ${index} of ${chunks.length} requests.`);
      break;
    }
  }

  const accepted = results.filter(
    (item) => item.status !== 'quarantined' && item.status !== 'rejected',
  );
  let merged: number | null = null;
  if (accepted.length > 0 && options.waitSeconds > 0) {
    merged = await waitForMerges(io, {
      base: base!,
      key: key!,
      source: options.source,
      ids: accepted.map((item) => item.sourceRecordId),
      waitSeconds: options.waitSeconds,
    });
  }
  printCounts(
    io,
    counts,
    merged,
    results.filter((item) => item.status === 'quarantined'),
  );
  return refused || counts.quarantined + counts.rejected > 0 ? EXIT.rejected : EXIT.ok;
}

/**
 * The worker imports accepted records and the dedup job merges them a moment
 * later. Polls the signed status route until nothing is queued and the merged
 * count holds still, or the wait runs out. Returns null if it never could ask.
 */
async function waitForMerges(
  io: Io,
  input: {
    base: string;
    key: { keyId: string; secret: string };
    source: IntakeSource;
    ids: string[];
    waitSeconds: number;
  },
): Promise<number | null> {
  const batches: string[][] = [];
  for (let at = 0; at < input.ids.length; at += MAX_BATCH_RECORDS) {
    batches.push(input.ids.slice(at, at + MAX_BATCH_RECORDS));
  }
  const deadline = Date.now() + input.waitSeconds * 1000;
  let last: { queued: number; merged: number } | null = null;
  for (;;) {
    let queued = 0;
    let merged = 0;
    for (const sourceRecordIds of batches) {
      const body = JSON.stringify({ sourceRecordIds });
      const response = await io.fetch(`${input.base}/api/intake/v1/${input.source}/status`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...signedHeaders(input.key, body) },
        body,
      });
      if (response.status !== 200) {
        io.err(`Could not read merge status (${response.status}).`);
        return last?.merged ?? null;
      }
      const reply = (await response.json()) as { records: { status: string; merged: boolean }[] };
      for (const record of reply.records) {
        if (record.status === 'queued') queued += 1;
        if (record.merged) merged += 1;
      }
    }
    const settled = queued === 0 && last !== null && last.queued === 0 && last.merged === merged;
    last = { queued, merged };
    if (settled) return merged;
    if (Date.now() >= deadline) {
      if (queued > 0) io.out(`${queued} record(s) still waiting for the worker; merged so far:`);
      return merged;
    }
    await io.sleep(1000);
  }
}
