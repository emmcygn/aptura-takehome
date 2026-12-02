import {
  Button,
  Card,
  Checkbox,
  CURRENT_PRIVACY_VERSION,
  CURRENT_TERMS_VERSION,
  Field,
  Form,
  Input,
  TextLink,
} from '@aptura/ui';
import { useState } from 'react';
import { describeProblem } from './problems';
import type { Session } from './session';

const emailPattern =
  /^(?:[A-Za-z0-9_'+-]+\.)*[A-Za-z0-9_'+-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}$/;
const fieldMessages = {
  email: 'Enter a valid email address (up to 254 characters).',
  password: 'Enter a password of up to 200 characters.',
  fullName: 'Enter your full name (up to 200 characters).',
  terms: 'Tick the box to agree to the Terms and confirm you have read the Privacy notice.',
};

type FieldErrors = Partial<Record<keyof typeof fieldMessages, string>>;

export function AuthForm({
  session,
  mode,
  returnTo,
}: {
  session: Session;
  mode: 'sign-in' | 'sign-up';
  returnTo?: string;
}) {
  const signUp = mode === 'sign-up';
  const [fields, setFields] = useState<FieldErrors>({});
  const [problem, setProblem] = useState<ReturnType<typeof describeProblem>>();
  const [working, setWorking] = useState(false);

  async function submit(data: FormData) {
    const email = String(data.get('email') ?? '').trim();
    const password = String(data.get('password') ?? '');
    const fullName = String(data.get('fullName') ?? '').trim();
    const errors: FieldErrors = {};
    if (email.length > 254 || !emailPattern.test(email)) errors.email = fieldMessages.email;
    if (password.length < (signUp ? 12 : 1) || password.length > 200) {
      errors.password = signUp
        ? 'Use between 12 and 200 characters for your password.'
        : fieldMessages.password;
    }
    if (signUp && (fullName.length === 0 || fullName.length > 200))
      errors.fullName = fieldMessages.fullName;
    if (signUp && data.get('terms') !== 'agreed') errors.terms = fieldMessages.terms;
    setFields(errors);
    setProblem(undefined);
    if (Object.keys(errors).length) return;

    setWorking(true);
    try {
      if (signUp) {
        // The versions are the wording on this page, so the server records what was agreed to.
        await session.signUp({
          email,
          password,
          fullName,
          termsVersion: CURRENT_TERMS_VERSION,
          privacyVersion: CURRENT_PRIVACY_VERSION,
        });
      } else await session.signIn({ email, password });
    } catch (error) {
      const failure = describeProblem(error, mode);
      const invalid: FieldErrors = {};
      for (const name of ['email', 'password', 'fullName'] as const) {
        if (failure.fields && Object.hasOwn(failure.fields, name))
          invalid[name] = fieldMessages[name];
      }
      setFields(invalid);
      setProblem(failure);
    } finally {
      setWorking(false);
    }
  }

  const other = signUp ? '/sign-in' : '/sign-up';
  const alternate = returnTo ? `${other}?returnTo=${encodeURIComponent(returnTo)}` : other;
  return (
    <Card>
      <Form onSubmit={submit}>
        {signUp && (
          <Field label="Full name" error={fields.fullName} required>
            <Input name="fullName" autoComplete="name" />
          </Field>
        )}
        <Field label="Email" error={fields.email} required>
          <Input
            name="email"
            type="email"
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
          />
        </Field>
        <Field
          label="Password"
          hint={signUp ? 'Use at least 12 characters.' : undefined}
          error={fields.password}
          required
        >
          <Input
            name="password"
            type="password"
            autoComplete={signUp ? 'new-password' : 'current-password'}
          />
        </Field>
        {signUp && (
          <Checkbox
            name="terms"
            value="agreed"
            required
            error={fields.terms}
            label={
              <>
                I agree to the{' '}
                <TextLink href="/legal/terms" target="_blank" rel="noopener">
                  Terms
                </TextLink>{' '}
                and have read the{' '}
                <TextLink href="/legal/privacy" target="_blank" rel="noopener">
                  Privacy notice
                </TextLink>
                .
              </>
            }
          />
        )}
        {problem && <ProblemText problem={problem} />}
        {working && <p role="status">{signUp ? 'Creating your account…' : 'Signing in…'}</p>}
        <Button type="submit" variant="primary">
          {signUp ? 'Create account' : 'Sign in'}
        </Button>
        <p>
          {signUp ? 'Already have an account? ' : 'New to Aptura? '}
          <TextLink href={alternate}>{signUp ? 'Sign in' : 'Create an expert account'}</TextLink>
        </p>
      </Form>
    </Card>
  );
}

export function ProblemText({ problem }: { problem: ReturnType<typeof describeProblem> }) {
  return (
    <div role="alert" className="text-danger">
      <p>{problem.message}</p>
      {problem.link && (
        <p>
          <a href={problem.link} className="underline">
            Go to the {problem.otherApp} app
          </a>
        </p>
      )}
      {problem.requestId && <p className="text-sm">Request ID: {problem.requestId}</p>}
    </div>
  );
}
