import { ExpertErasedError } from '@aptura/db';
import { expect, it } from 'vitest';
import { toAppError } from './errors.js';

it.each([
  ['23001', 'files_signed_pdf_held', 'signed_pdf_held'],
  ['23001', 'contracts_hold_release_immutable', 'hold_release_locked'],
  ['23001', 'contracts_signed_erasure_only', 'hold_release_required'],
  ['55000', 'contracts_signed_erasure_only', 'hold_release_required'],
  ['23505', 'files_storage_key_unique', 'file_key_conflict'],
  ['23001', 'files_deleted_immutable', 'file_deleted'],
  ['23001', 'files_purge_order', 'file_purge_not_allowed'],
  ['23001', 'expert_profiles_cv_file_available', 'cv_file_unavailable'],
  ['23001', 'contracts_signed_file_available', 'signed_pdf_unavailable'],
  ['23503', 'expert_profiles_cv_file_fk', 'file_owner_mismatch'],
  ['23503', 'contracts_signed_file_fk', 'file_owner_mismatch'],
  ['25000', 'files_hold_read_committed', 'internal_error'],
])('maps %s / %s to %s', (code, constraint_name, reason) => {
  const error = Object.assign(new Error('personal data canary'), {
    name: 'PostgresError',
    code,
    constraint_name,
  });
  expect(toAppError(error)).toMatchObject({ reason });
  expect(toAppError(error)?.message).not.toContain('canary');
});

it('only trusts the exported erased-expert error', () => {
  const Impostor = class ExpertErasedError extends Error {};
  expect(toAppError(new Impostor())).toBeUndefined();
  expect(toAppError(new ExpertErasedError('private-id'))).toMatchObject({
    reason: 'expert_erased',
  });
});
