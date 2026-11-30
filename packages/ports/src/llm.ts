import type { z } from 'zod';

export interface LlmPort {
  generateObject<T>(a: {
    purpose: string;
    system: string;
    prompt: string;
    schema: z.ZodType<T>;
    documents?: { mediaType: string; data: Uint8Array }[];
  }): Promise<T>;
}
