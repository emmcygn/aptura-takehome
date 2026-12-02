import { Button, Card, LegalFooter, UiProvider } from '@aptura/ui';
import { DENSITY } from './site';
import { useState } from 'react';
import { isInviteToken } from './invite';
import { createApi } from './trpc';

/** A topic link from an expert email (C23): `<expertId>.<topic>.<signature>`. */
const TOPIC_TOKEN = /^[0-9a-f-]{36}\.(new_projects|bring_back|reminders)\.[A-Za-z0-9_-]{43}$/;

const TOPIC_WORDS: Record<string, string> = {
  new_projects: 'new project invitations',
  bring_back: 'invitations to come back for new projects',
  reminders: 'reminders about your applications',
};

/**
 * The public unsubscribe page. Outreach emails link here with `?token=`; expert emails
 * with an optional topic (Bring back, project invites) link here with `?topic=`.
 * No sign-in needed.
 */
export function Unsubscribe() {
  const search = new URLSearchParams(location.search);
  const token = search.get('token');
  const topicToken = search.get('topic');
  const [state, setState] = useState<'ready' | 'working' | 'done' | 'failed'>('ready');
  const topic = topicToken !== null && TOPIC_TOKEN.test(topicToken) ? topicToken : null;
  const valid = topic !== null || isInviteToken(token);
  const topicWords = topic === null ? undefined : TOPIC_WORDS[topic.split('.')[1] ?? ''];
  return (
    <UiProvider density={DENSITY}>
      <main className="mx-auto flex w-full max-w-md flex-col gap-stack px-4 pt-16 pb-10">
        <Card className="flex flex-col gap-3">
          <h1 className="font-heading text-2xl">Unsubscribe</h1>
          {!valid ? (
            <p>This unsubscribe link is not complete. Copy the whole link from the email.</p>
          ) : state === 'done' ? (
            <p role="status">
              {topicWords === undefined
                ? 'You are unsubscribed. We will not email you about expert work again.'
                : `You are unsubscribed from ${topicWords}. Emails about your own applications and payments still arrive.`}
            </p>
          ) : (
            <>
              <p>
                {topicWords === undefined
                  ? 'Stop all emails from Aptura about expert work?'
                  : `Stop ${topicWords} from Aptura?`}
              </p>
              {state === 'failed' && <p role="alert">That did not work. Please try again.</p>}
              <div>
                <Button
                  variant="primary"
                  loading={state === 'working'}
                  onClick={async () => {
                    setState('working');
                    try {
                      if (topic !== null) {
                        await createApi().notifications.unsubscribeTopic.mutate({ token: topic });
                      } else {
                        await createApi().outreach.unsubscribe.mutate({ token: token ?? '' });
                      }
                      setState('done');
                    } catch {
                      setState('failed');
                    }
                  }}
                >
                  Unsubscribe
                </Button>
              </div>
            </>
          )}
        </Card>
      </main>
      <LegalFooter />
    </UiProvider>
  );
}
