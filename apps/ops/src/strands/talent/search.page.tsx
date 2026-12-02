import { CardSkeleton, Loading } from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { usePrivateApi } from '../../router';
import { SearchPool } from './search-pool';
import { AccessBoundary, LoadProblem } from './talent-support';

export default function Page() {
  return (
    <AccessBoundary subject="pool search">
      <Search />
    </AccessBoundary>
  );
}

function Search() {
  const scope = usePrivateApi();
  const options = useQuery({
    ...scope.query(['talent', 'search-options'], (rpc, signal) =>
      rpc.search.options.query(undefined, { signal }),
    ),
    gcTime: 0,
  });
  if (options.isPending) {
    return (
      <Loading label="Loading search…">
        <CardSkeleton />
      </Loading>
    );
  }
  if (!options.data) {
    return (
      <LoadProblem error={options.error} subject="pool search" onRetry={() => options.refetch()} />
    );
  }
  return <SearchPool options={options.data} />;
}
