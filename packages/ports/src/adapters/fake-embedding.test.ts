import { describe, expect, it } from 'vitest';
import { FakeEmbedding } from './fake-embedding.js';

const embedding = new FakeEmbedding({ NODE_ENV: 'test' });

describe('FakeEmbedding', () => {
  it('returns 1024-dimension unit vectors', async () => {
    const [v] = await embedding.embed(['hello']);
    expect(embedding.dimensions).toBe(1024);
    expect(v).toHaveLength(1024);
    const norm = Math.sqrt((v ?? []).reduce((s, x) => s + x * x, 0));
    expect(norm).toBeCloseTo(1, 9);
  });

  it('is deterministic per text and differs between texts', async () => {
    const [a1, b] = await embedding.embed(['same', 'other']);
    const [a2] = await embedding.embed(['same']);
    expect(a1).toEqual(a2);
    expect(a1).not.toEqual(b);
  });

  it('returns one vector per input, in order', async () => {
    expect(await embedding.embed([])).toEqual([]);
    expect(await embedding.embed(['a', 'b', 'c'])).toHaveLength(3);
  });
});
