import { Button } from '@aptura/ui';
import type { ApiScope } from '../../trpc';

type Review = Awaited<ReturnType<ApiScope['rpc']['applications']['opsGet']['query']>>;

/** Why Pass is off. Every reason is listed, so a new one is a type error here. */
const reasons: Record<NonNullable<Review['actions']['pass']>, string> = {
  steps_unfinished: 'The expert hasn’t finished the required steps.',
  result_updating: 'The result is updating. Try again in a moment.',
  expert_erased: 'This expert’s personal data has been erased.',
  stale_state: 'There is no decision to make at this status.',
};

/** The only decision in the first demo. The server checks everything again. */
export function ReviewForm({
  refusal,
  busy,
  message,
  reloadRequired,
  reload,
  pass,
}: {
  refusal: Review['actions']['pass'];
  busy: boolean;
  message: string | null;
  reloadRequired: boolean;
  reload: () => void;
  pass: () => void;
}) {
  return (
    <section aria-labelledby="review-decision" className="flex min-w-0 flex-col gap-3">
      <h2 id="review-decision" className="font-heading text-[1.375rem] leading-tight">
        Decision
      </h2>
      {message !== null && <p role="alert">{message}</p>}
      {reloadRequired ? (
        <Button className="self-start" disabled={busy} onClick={reload}>
          Reload application
        </Button>
      ) : refusal === null ? (
        <>
          <p className="text-sm">
            Pass is final. After you pass, you can send this expert an offer.
          </p>
          <Button variant="primary" className="self-start" disabled={busy} onClick={pass}>
            {busy ? 'Passing…' : 'Pass'}
          </Button>
        </>
      ) : (
        <p className="text-sm">{reasons[refusal]}</p>
      )}
    </section>
  );
}
