import type { Env } from '@aptura/config';
import { assertFakeAllowed } from './fake-environment.js';
import type { EmbeddingPort } from '../embedding.js';
import { SeededRng } from './seeded.js';

/** Deterministic pseudo-embeddings: same text, same unit vector. */
export class FakeEmbedding implements EmbeddingPort {
  constructor(private readonly env: Pick<Env, 'NODE_ENV'>) {
    assertFakeAllowed(env);
  }

  readonly dimensions = 1024 as const;

  embed(texts: string[]): Promise<number[][]> {
    assertFakeAllowed(this.env);
    return Promise.resolve(texts.map((text) => this.vectorFor(text)));
  }

  private vectorFor(text: string): number[] {
    const rng = SeededRng.fromText('embedding', text);
    const raw = Array.from({ length: this.dimensions }, () => rng.gaussian());
    const norm = Math.sqrt(raw.reduce((sum, x) => sum + x * x, 0));
    return raw.map((x) => x / norm);
  }
}
