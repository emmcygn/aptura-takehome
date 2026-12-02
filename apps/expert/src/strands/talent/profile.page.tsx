import { CardSkeleton, ErrorState, Loading } from '@aptura/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { PageProps } from '../../pages';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import { PageSlot } from '../../slots';
import { privateQuery } from '../pipeline/details-access';
import { CvReview } from './cv-review';
import { TalentGate } from './talent-gate';
import { TermPicker } from './term-picker';

const MINE_KEY = ['talent', 'my-terms'] as const;
const OPTIONS_KEY = ['talent', 'term-options'] as const;
/** Any of these could mean we've lost access, so every private section is hidden and cleared. */
const LOST: readonly (number | undefined)[] = [401, 403, 404, 410];
const isLost = (error: unknown) => {
  if (error == null) return false;
  const { status, unavailable, reason } = describeProblem(error);
  return LOST.includes(status) || unavailable || reason === 'account_blocked';
};

/**
 * Every private section on this page shares one access state, through its gate. We can't tell
 * whether a refusal is about one section or the whole account, so any refusal hides and clears
 * them all, including other strands' sections in the slot, until each one's Retry starts it from
 * fresh reads. The slot keeps its own gate, so its messages stay its own.
 */
export default function Page({ params }: PageProps) {
  return (
    <>
      <TalentGate>
        <CvReview />
        <MyTerms />
      </TalentGate>
      <PageSlot name="profile" params={params} />
    </>
  );
}

function MyTerms() {
  const scope = usePrivateApi();
  const cache = useQueryClient();
  // A refusal from either read closes the gate and removes both, even if terms are showing.
  // A reply that started before the refusal never counts.
  const mine = useQuery({
    ...privateQuery(
      scope,
      cache,
      MINE_KEY,
      (rpc, signal) => rpc.profiles.getMine.query(undefined, { signal }),
      isLost,
    ),
    // Always start from what's saved now.
    gcTime: 0,
  });
  const options = useQuery({
    ...privateQuery(
      scope,
      cache,
      OPTIONS_KEY,
      (rpc, signal) => rpc.profiles.listTerms.query(undefined, { signal }),
      isLost,
    ),
    staleTime: Infinity,
  });

  // The gate is already hiding this, so never show what's left for a moment.
  if (isLost(mine.error) || isLost(options.error)) return null;
  if (mine.isPending || options.isPending) {
    return (
      <Loading label="Loading your profile…">
        <CardSkeleton />
      </Loading>
    );
  }
  if (!mine.data || !options.data) {
    return (
      <ErrorState
        title="We couldn't load your profile"
        message={describeProblem(mine.error ?? options.error).message}
        onRetry={() => Promise.all([mine.refetch(), options.refetch()])}
      />
    );
  }
  return (
    <TermPicker
      mine={mine.data}
      options={options.data}
      isOutOfDate={mine.isError}
      reload={async () => (await mine.refetch()).isSuccess}
    />
  );
}
