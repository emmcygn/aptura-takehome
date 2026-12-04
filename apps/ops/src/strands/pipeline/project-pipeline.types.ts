export type ColumnId =
  'matched' | 'invited' | 'test' | 'identity' | 'bank' | 'terms' | 'ready' | 'staffed' | 'out';

export type PipelineCardData = {
  expertId: string;
  name: string;
  column: Exclude<ColumnId, 'matched'>;
  source: string;
  daysInColumn: number;
  applicationId: string | null;
  heldResult: boolean;
  chips: Record<'identity' | 'bank' | 'test' | 'terms', 'done' | 'missing' | 'stale'>;
  lastChasedAt: Date | string | null;
  nextCall: {
    id: string;
    title: string;
    startsAt: Date | string;
    joinUrl: string | null;
  } | null;
};

export type MatchCardData = {
  expertId: string;
  name: string;
  score: number;
  reasons: readonly { label: string; detail: string; weight: number }[];
};
