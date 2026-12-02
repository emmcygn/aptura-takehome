import { Button, Card, UiProvider } from '@aptura/ui';
import { DENSITY } from './site';
import { useState } from 'react';
import { isInviteToken } from './invite';
import { createApi } from './trpc';

/** The public unsubscribe page linked from every outreach email. No sign-in needed. */
export function Unsubscribe() {
  const token = new URLSearchParams(location.search).get('token');
  const [state, setState] = useState<'ready' | 'working' | 'done' | 'failed'>('ready');
  const valid = isInviteToken(token);
  return (
    <UiProvider density={DENSITY}>
      <main className="mx-auto flex w-full max-w-md flex-col gap-stack px-4 pt-16 pb-10">
        <Card className="flex flex-col gap-3">
          <h1 className="font-heading text-2xl">Unsubscribe</h1>
          {!valid ? (
            <p>This unsubscribe link is not complete. Copy the whole link from the email.</p>
          ) : state === 'done' ? (
            <p role="status">
              You are unsubscribed. We will not email you about expert work again.
            </p>
          ) : (
            <>
              <p>Stop all emails from Aptura about expert work?</p>
              {state === 'failed' && <p role="alert">That did not work. Please try again.</p>}
              <div>
                <Button
                  variant="primary"
                  loading={state === 'working'}
                  onClick={async () => {
                    setState('working');
                    try {
                      await createApi().outreach.unsubscribe.mutate({ token });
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
    </UiProvider>
  );
}
