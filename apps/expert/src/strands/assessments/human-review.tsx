import { Card } from '@aptura/ui';

/**
 * Where an expert asks a person to look again. The same inbox the emails name
 * (`apps/api/src/core/email/templates/layout.ts`). Draft: solicitor to review.
 */
export const REVIEW_EMAIL = 'experts@aptura.example';

function ReviewLink({ subject }: { subject: string }) {
  return (
    <a
      className="font-medium underline underline-offset-2"
      href={`mailto:${REVIEW_EMAIL}?subject=${encodeURIComponent(subject)}`}
    >
      {REVIEW_EMAIL}
    </a>
  );
}

/** Under a result: a person can look again, and how to ask (compliance C6). */
export function AskForReview({ title }: { title: string }) {
  return (
    <p data-testid="ask-for-review">
      If you think something went wrong, ask a person to review it: email{' '}
      <ReviewLink subject={`Please review my result: ${title}`} />. You don&apos;t need to give a
      reason, and a person on the Aptura team will reply.
    </p>
  );
}

/**
 * Says that tiers exist, that a person reviews them and how to ask for a review (compliance C4).
 * It never names a tier: experts are not shown which tier they are in.
 */
export function TierNotice() {
  return (
    <Card title="How we decide who to offer work to">
      <div className="flex flex-col gap-2" data-testid="tier-notice">
        <p>
          When you work on a project, the Aptura team rates the quality of that work. We use those
          ratings to group experts, which decides who we offer new work to first.
        </p>
        <p>
          Rules suggest a group, and a person on the team can check and change it. We don&apos;t
          show the groups in the app, but they are part of your record, and you can ask for a copy
          of your data.
        </p>
        <p>
          If you think a decision about you is wrong, ask a person to review it: email{' '}
          <ReviewLink subject="Please review a decision about my work" />.
        </p>
      </div>
    </Card>
  );
}
