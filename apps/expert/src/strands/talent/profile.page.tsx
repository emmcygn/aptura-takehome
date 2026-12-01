import { CardSkeleton, EmptyState, ErrorState, Loading } from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import type { PageProps } from '../../pages';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import { PageSlot } from '../../slots';
import { TermPicker } from './term-picker';

export default function Page({ params }: PageProps) {
  return (
    <>
      <MyTerms />
      <PageSlot name="profile" params={params} />
    </>
  );
}

function MyTerms() {
  const scope = usePrivateApi();
  const mine = useQuery({
    ...scope.query(['talent', 'my-terms'], (rpc, signal) =>
      rpc.profiles.getMine.query(undefined, { signal }),
    ),
    // Always start from what's saved now.
    gcTime: 0,
  });
  const options = useQuery({
    ...scope.query(['talent', 'term-options'], (rpc, signal) =>
      rpc.profiles.listTerms.query(undefined, { signal }),
    ),
    staleTime: Infinity,
  });

  if (mine.isPending || options.isPending) {
    return (
      <Loading label="Loading your profile…">
        <CardSkeleton />
      </Loading>
    );
  }
  if (!mine.data || !options.data) {
    const problem = describeProblem(mine.error ?? options.error);
    if (problem.status === 401 || problem.status === 403 || problem.unavailable) {
      return (
        <EmptyState
          title="You can't open your profile right now"
          titleAs="p"
          description="Sign in again. If that doesn't help, contact the Aptura team."
        />
      );
    }
    return (
      <ErrorState
        title="We couldn't load your profile"
        message={problem.message}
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
