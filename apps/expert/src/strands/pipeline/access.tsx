import { CardSkeleton, ErrorState, Loading } from '@aptura/ui';
import { useQueryClient } from '@tanstack/react-query';
import {
  createContext,
  Fragment,
  useContext,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { accessStore, isLostAccess, type AccessStore } from './details-access';

export { detailsKey, isLostAccess, jobQuery, privateQuery, untilStopped } from './details-access';

type Shown = { store: AccessStore; owner: object; period: number };
const ShownContext = createContext<Shown | null>(null);

type GateProps = { title: string; message: string; children: ReactNode };

/**
 * Put this around everything private on a page. It hides and closes what is inside it, as
 * `details-access.ts` says. The title and message are for when it is closed.
 */
export function AccessGate({ title, message, children }: GateProps) {
  const store = accessStore(useQueryClient());
  const owner = useRef({}).current;
  const [, redraw] = useReducer((count: number) => count + 1, 0);
  // Read each time this draws, not only when told, so whatever makes it draw sees the latest.
  const state = store.get();
  // The last period that this page was opened in, or that its person chose Retry in.
  const [accepted, setAccepted] = useState(state.period);
  // `Activity` removes the other kinds of effect while it hides a page, but not this kind. So a
  // hidden page still hears a refusal, and closes in the same update that shows it again. Any
  // later than that, and what is inside it could read first.
  useInsertionEffect(() => store.subscribe(redraw), [store]);
  // For a change between the first render and that effect. State cannot be set there.
  useLayoutEffect(redraw, [store]);
  const { period } = state;
  const shown = useMemo(() => ({ store, owner, period }), [store, owner, period]);
  if (state.checking) {
    return (
      <Loading label="Checking your access…">
        <CardSkeleton />
      </Loading>
    );
  }
  if (state.closedAt > accepted) {
    return (
      <ErrorState title={title} message={message} onRetry={() => setAccepted(store.get().period)} />
    );
  }
  return (
    <ShownContext value={shown}>
      {state.notice?.owner === owner && (
        <p role="alert" className="font-medium text-danger">
          {state.notice.text}
        </p>
      )}
      {/* A new period builds everything inside again, so no old value can stay. */}
      <Fragment key={period}>{children}</Fragment>
    </ShownContext>
  );
}

/** For parts that can be used alone. They are never without a gate, so this is never off. */
export function EnsureGate({ children, ...text }: GateProps) {
  const inside = useContext(ShownContext) !== null;
  return inside ? children : <AccessGate {...text}>{children}</AccessGate>;
}

/**
 * What the parts inside a gate use. All of it still works after they have gone, so a late reply
 * still reaches every page that is open. Settle the action's own marker first, because these
 * take the part off the screen at once.
 */
export function useAccess() {
  const shown = useContext(ShownContext);
  if (shown === null) throw new Error('Private data needs an access gate');
  return useMemo(() => {
    const { store, owner, period } = shown;
    return {
      /** True once anything has been refused since this was shown. Then it must not read. */
      isStale: () => store.get().period !== period,
      /** Removes this page's message from the last refused action. */
      onStart: () => store.clearNotice(owner),
      close: store.close,
      /** If this may be lost access, closes every page until Retry, and gives true. */
      closeIfLost(error: unknown): boolean {
        if (!isLostAccess(error)) return false;
        store.close();
        return true;
      },
      /**
       * If this may be lost access, clears everything, then lets each open page read for itself,
       * and gives true. This page also shows `text`.
       */
      readIfLost(error: unknown, text?: string): boolean {
        if (!isLostAccess(error)) return false;
        store.readAgain(text === undefined ? null : { owner, text });
        return true;
      },
      /**
       * Waits for an action that has no marker to settle first. If it may be lost access, every
       * page is hidden and cleared before this rejects, so nothing after it can run on old
       * access. A success from before a refusal rejects too, so it cannot open a late link.
       */
      async action<T>(request: Promise<T>, text?: string): Promise<T> {
        let result: T;
        try {
          result = await request;
        } catch (error) {
          if (isLostAccess(error)) {
            store.readAgain(text === undefined ? null : { owner, text });
          }
          throw error;
        }
        if (store.get().period !== period) {
          throw new DOMException('Access was lost after this action started', 'AbortError');
        }
        return result;
      },
      /** Hides everything until `read` works. Then this page also shows `text`. */
      checkFirst(read: () => Promise<unknown>, text: string) {
        void store.checkFirst(read, { owner, text });
      },
    };
  }, [shown]);
}
