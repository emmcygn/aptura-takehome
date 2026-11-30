export interface EmbeddingPort {
  readonly dimensions: 1024;
  embed(texts: string[]): Promise<number[][]>;
}
