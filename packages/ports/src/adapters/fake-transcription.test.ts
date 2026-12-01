import { describe, expect, it } from 'vitest';
import { FakeTranscription } from './fake-transcription.js';

const t = new FakeTranscription({ NODE_ENV: 'test' });

describe('FakeTranscription', () => {
  it('is deterministic per file key', async () => {
    expect(await t.transcribe('video/a.webm')).toEqual(await t.transcribe('video/a.webm'));
    expect(await t.transcribe('video/a.webm')).not.toEqual(await t.transcribe('video/b.webm'));
  });

  it('returns ordered, non-overlapping segments that make up the text', async () => {
    const { text, segments } = await t.transcribe('video/a.webm');
    expect(segments.length).toBeGreaterThanOrEqual(3);
    segments.forEach((s, i) => {
      expect(s.endMs).toBeGreaterThan(s.startMs);
      if (i > 0) expect(s.startMs).toBeGreaterThanOrEqual(segments[i - 1]?.endMs ?? 0);
    });
    expect(text).toBe(segments.map((s) => s.text).join(' '));
  });
});
