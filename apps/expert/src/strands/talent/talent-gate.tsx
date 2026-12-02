import { Button, CardSkeleton, EmptyState, Loading } from '@aptura/ui';
import { useQueryClient } from '@tanstack/react-query';
import {
  Fragment,
  useInsertionEffect,
  useLayoutEffect,
  useReducer,
  useState,
  type ReactNode,
} from 'react';
import { accessStore } from '../pipeline/details-access';

/**
 * Hides this page's Talent sections whenever any private section here is refused, using the same
 * access state as the Pipeline section's gate. Its Retry has its own name, so the page never has
 * two buttons that look the same. It works like `AccessGate`, apart from its words.
 */
export function TalentGate({ children }: { children: ReactNode }) {
  const store = accessStore(useQueryClient());
  const [, redraw] = useReducer((count: number) => count + 1, 0);
  // Read each time this draws, not only when told, so whatever makes it draw sees the latest.
  const state = store.get();
  // The last period this section was opened in, or that its person chose Retry in.
  const [accepted, setAccepted] = useState(state.period);
  // As in `AccessGate`: a hidden page still hears a refusal, and hides in the same update.
  useInsertionEffect(() => store.subscribe(redraw), [store]);
  // For a change between the first render and that effect.
  useLayoutEffect(redraw, [store]);
  if (state.checking) {
    return (
      <Loading label="Checking your access…">
        <CardSkeleton />
      </Loading>
    );
  }
  if (state.closedAt > accepted) {
    return (
      <EmptyState
        title="You can't open your profile right now"
        titleAs="p"
        description="Sign in again. If that doesn't help, contact the Aptura team."
        action={
          <Button onClick={() => setAccepted(store.get().period)}>Load my skills again</Button>
        }
      />
    );
  }
  // A new period builds everything inside again, so no old value can stay.
  return <Fragment key={state.period}>{children}</Fragment>;
}
