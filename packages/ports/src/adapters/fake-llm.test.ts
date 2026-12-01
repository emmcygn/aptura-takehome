import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { FakeLlm } from './fake-llm.js';

const llm = new FakeLlm({ NODE_ENV: 'test' });
const base = { purpose: 'test', system: 's', prompt: 'p' };

const expertSchema = z.object({
  name: z.string().min(3).max(40),
  email: z.email(),
  id: z.uuid(),
  homepage: z.url(),
  yearsExperience: z.number().int().min(0).max(40),
  score: z.number().min(0).max(1),
  active: z.boolean(),
  seniority: z.enum(['junior', 'mid', 'senior']),
  kind: z.literal('expert'),
  skills: z.array(z.string()).min(2).max(4),
  nickname: z.string().optional(),
  manager: z.string().nullable(),
  startedAt: z.date(),
  isoStart: z.iso.datetime(),
  contact: z.union([z.object({ phone: z.string() }), z.object({ address: z.string() })]),
  tags: z.record(z.string(), z.number()),
  pair: z.tuple([z.string(), z.number()]),
  role: z.discriminatedUnion('t', [
    z.object({ t: z.literal('a'), a: z.string() }),
    z.object({ t: z.literal('b'), b: z.number() }),
  ]),
  withDefault: z.string().default('x'),
  merged: z.intersection(z.object({ a: z.string() }), z.object({ b: z.number() })),
  code: z.string().length(6),
  count: z.number().positive(),
  nested: z.object({ list: z.array(z.object({ k: z.string(), v: z.number().int() })) }),
});

describe('FakeLlm', () => {
  it('returns schema-valid output for a broad schema', async () => {
    const out = await llm.generateObject({ ...base, schema: expertSchema });
    expect(expertSchema.safeParse(out).success).toBe(true);
  });

  it('is deterministic for the same (purpose, prompt)', async () => {
    const a = await llm.generateObject({ ...base, schema: expertSchema });
    const b = await llm.generateObject({ ...base, schema: expertSchema });
    expect(a).toEqual(b);
  });

  it('differs when the prompt or purpose differs', async () => {
    const a = await llm.generateObject({ ...base, schema: expertSchema });
    const b = await llm.generateObject({ ...base, prompt: 'other', schema: expertSchema });
    const c = await llm.generateObject({ ...base, purpose: 'other', schema: expertSchema });
    expect(b).not.toEqual(a);
    expect(c).not.toEqual(a);
  });

  it('stays valid across many seeds', async () => {
    for (let i = 0; i < 200; i++) {
      const out = await llm.generateObject({ ...base, prompt: `seed-${i}`, schema: expertSchema });
      expect(expertSchema.safeParse(out).success).toBe(true);
    }
  });

  it('handles recursive schemas without looping forever', async () => {
    interface Tree {
      label: string;
      children: Tree[];
    }
    const tree: z.ZodType<Tree> = z.lazy(() =>
      z.object({ label: z.string(), children: z.array(tree) }),
    );
    const out = await llm.generateObject({ ...base, schema: tree });
    expect(tree.safeParse(out).success).toBe(true);
  });

  it('handles top-level primitives and arrays', async () => {
    expect(typeof (await llm.generateObject({ ...base, schema: z.string() }))).toBe('string');
    const arr = await llm.generateObject({ ...base, schema: z.array(z.number().int()).min(1) });
    expect(arr.length).toBeGreaterThanOrEqual(1);
  });

  it('rejects with a clear error when a schema cannot be satisfied generically', async () => {
    await expect(
      llm.generateObject({ ...base, schema: z.string().regex(/^\d{3}-[A-Z]{2}$/) }),
    ).rejects.toThrow(/fake llm/i);
  });
});
