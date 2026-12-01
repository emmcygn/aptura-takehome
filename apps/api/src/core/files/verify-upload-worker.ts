import { parentPort, workerData } from 'node:worker_threads';
import { inspectUploadBytes } from './check-upload.js';

const input: unknown = workerData;
if (
  parentPort === null ||
  typeof input !== 'object' ||
  input === null ||
  !('bytes' in input) ||
  !(input.bytes instanceof Uint8Array) ||
  !('contentType' in input) ||
  typeof input.contentType !== 'string' ||
  !('size' in input) ||
  typeof input.size !== 'number'
)
  throw new Error('Invalid document check input');

parentPort.postMessage(inspectUploadBytes(input.bytes, input.contentType, input.size));
