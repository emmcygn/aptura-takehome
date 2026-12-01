import type { Db, Tx } from '@aptura/db';
import { z } from 'zod';

export interface CvIntake {
  accept(tx: Tx, input: { expertId: string; fileId: string }): Promise<{ parseId: string | null }>;
}

export type AttachCvResult =
  | { status: 'attached' | 'already_attached'; fileId: string; parseId: string | null }
  | {
      status: 'refused';
      reason: 'not_found' | 'file_not_ready' | 'cv_older_file' | 'account_blocked';
    };

export type ApplicationCv =
  | { applicationId: string; expertId: string; state: 'available'; fileId: string }
  | {
      applicationId: string;
      expertId: string;
      state: 'no_cv' | 'missing' | 'erased';
      fileId: null;
    };

export interface CvContracts {
  attachCv(db: Db, input: { expertId: string; fileId: string }): Promise<AttachCvResult>;
  getApplicationCv(db: Db | Tx, applicationId: string): Promise<ApplicationCv | null>;
  listApplicationCvs(
    db: Db | Tx,
    input: { afterApplicationId: string | null; limit: number },
  ): Promise<{
    rows: readonly ApplicationCv[];
    nextApplicationId: string | null;
  }>;
}

export const listApplicationCvsInputSchema = z.strictObject({
  afterApplicationId: z.uuid().nullable(),
  limit: z.int().min(1).max(100),
});
