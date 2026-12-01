import { parentPort } from 'node:worker_threads';
import { inspectUploadBytes } from './check-upload.js';

const port = parentPort;
if (port === null) throw new Error('Document check requires a worker');
port.once('message', (input: unknown) => {
  if (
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

  port.postMessage(inspectUploadBytes(input.bytes, input.contentType, input.size));
  port.close();
});
port.postMessage('ready');
