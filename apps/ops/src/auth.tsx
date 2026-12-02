import { Button, Card, Field, Form, Input } from '@aptura/ui';
import { useState } from 'react';
import { describeProblem } from './problems';
import type { Session } from './session';

const emailPattern =
  /^(?:[A-Za-z0-9_'+-]+\.)*[A-Za-z0-9_'+-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}$/;
const fieldMessages = {
  email: 'Enter a valid email address (up to 254 characters).',
  password: 'Enter a password of up to 200 characters.',
};

type FieldErrors = Partial<Record<keyof typeof fieldMessages, string>>;

export function AuthForm({ session }: { session: Session }) {
  const [fields, setFields] = useState<FieldErrors>({});
  const [problem, setProblem] = useState<ReturnType<typeof describeProblem>>();
  const [working, setWorking] = useState(false);

  async function submit(data: FormData) {
    const email = String(data.get('email') ?? '').trim();
    const password = String(data.get('password') ?? '');
    const errors: FieldErrors = {};
    if (email.length > 254 || !emailPattern.test(email)) errors.email = fieldMessages.email;
    if (password.length < 1 || password.length > 200) errors.password = fieldMessages.password;
    setFields(errors);
    setProblem(undefined);
    if (Object.keys(errors).length) return;

    setWorking(true);
    try {
      await session.signIn({ email, password });
    } catch (error) {
      const failure = describeProblem(error, 'sign-in');
      const invalid: FieldErrors = {};
      for (const name of ['email', 'password'] as const) {
        if (failure.fields && Object.hasOwn(failure.fields, name))
          invalid[name] = fieldMessages[name];
      }
      setFields(invalid);
      setProblem(failure);
    } finally {
      setWorking(false);
    }
  }

  return (
    <Card>
      <Form onSubmit={submit}>
        <Field label="Email" error={fields.email} required>
          <Input
            name="email"
            type="email"
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
          />
        </Field>
        <Field label="Password" error={fields.password} required>
          <Input name="password" type="password" autoComplete="current-password" />
        </Field>
        {problem && <ProblemText problem={problem} />}
        {working && <p role="status">Signing in…</p>}
        <Button type="submit" variant="primary">
          Sign in
        </Button>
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
