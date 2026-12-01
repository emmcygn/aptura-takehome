import type { Db } from '@aptura/db';
import { z } from 'zod';
import { validateHookNames, type DemoCv, type NamedDemoHook } from './hooks.js';

const cvContents = z
  .strictObject({
    fileId: z.guid().transform((value) => value.toLowerCase()),
    bytes: z.instanceof(Uint8Array).refine(({ byteLength }) => byteLength > 0),
    contentType: z.string().min(1).max(128),
  })
  .array();

export async function runDemoHooks(
  db: Db,
  hooks: readonly NamedDemoHook[],
  materialize: (cv: DemoCv) => Promise<void>,
): Promise<void> {
  validateHookNames(hooks);
  const contents = new Map<string, DemoCv>();
  for (const hook of hooks) {
    let cvs: readonly DemoCv[];
    try {
      cvs = cvContents.parse((await hook.cvContents?.()) ?? []);
    } catch {
      throw new Error(`Demo CV hook failed (${hook.name})`);
    }
    for (const cv of cvs) {
      if (contents.has(cv.fileId)) throw new Error('Duplicate demo CV reservation');
      contents.set(cv.fileId, cv);
    }
  }
  for (const cv of contents.values()) await materialize(cv);
  for (const hook of hooks) {
    try {
      await hook.afterCoreSeed?.({ db });
    } catch {
      throw new Error(`Demo seed hook failed (${hook.name})`);
    }
  }
}
