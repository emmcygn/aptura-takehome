export interface TranscriptionPort {
  transcribe(fileKey: string): Promise<{
    text: string;
    segments: { startMs: number; endMs: number; text: string }[];
  }>;
}
