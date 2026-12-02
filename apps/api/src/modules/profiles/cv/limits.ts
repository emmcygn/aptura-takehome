/** Limits for reading one CV. A file over a limit is refused, and never cut short. */
export const CV_LIMITS = {
  /** Smaller than the 10 MB upload limit. A bigger file can still be stored. */
  bytes: 5 * 1024 * 1024,
  pages: 10,
  /** Text before cleaning. This stops a small file that expands into a huge one. */
  rawChars: 120_000,
  /** Text that's saved and sent. */
  chars: 30_000,
  /** With fewer letters than this, it's probably a scan. */
  minLetters: 30,
  /** For the thread to start. In development, this includes compiling it. */
  startMs: 6_000,
  extractMs: 5_000,
} as const;
