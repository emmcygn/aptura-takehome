import type { Env } from '@aptura/config';
import { assertFakeAllowed } from './fake-environment.js';
import type { TranscriptionPort } from '../transcription.js';
import { SeededRng } from './seeded.js';

const SENTENCES = [
  'I have spent the last several years leading delivery for regulated clients.',
  'My approach starts with understanding what the decision is actually for.',
  'In one engagement we cut onboarding time by roughly a third.',
  'I would begin by interviewing the people closest to the problem.',
  'The main risk there is data quality, so I validate sources early.',
  'I am comfortable presenting findings to senior stakeholders.',
  'Looking back, I would have involved legal sooner.',
  'That is the part of the work I enjoy the most.',
];

/** Canned, deterministic transcript derived from the file key. */
export class FakeTranscription implements TranscriptionPort {
  constructor(private readonly env: Pick<Env, 'NODE_ENV'>) {
    assertFakeAllowed(env);
  }

  transcribe(fileKey: string): Promise<{
    text: string;
    segments: { startMs: number; endMs: number; text: string }[];
  }> {
    assertFakeAllowed(this.env);
    const rng = SeededRng.fromText('transcription', fileKey);
    const count = rng.int(3, 6);
    let cursor = 0;
    const segments = Array.from({ length: count }, () => {
      const startMs = cursor;
      const endMs = startMs + rng.int(3000, 9000);
      cursor = endMs + rng.int(200, 800);
      return { startMs, endMs, text: rng.pick(SENTENCES) };
    });
    return Promise.resolve({ text: segments.map((s) => s.text).join(' '), segments });
  }
}
