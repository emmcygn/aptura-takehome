import { Badge, Button, Card, ErrorState, Field, Input, Select } from '@aptura/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { PageProps } from '../../pages';
import { describeProblem } from '../../problems';
import { safeReturnPath } from '../../return-path';
import { usePrivateApi } from '../../router';
import { payoutStatusKey } from './payout-api';

const COUNTRIES = [
  { value: 'GB', label: 'United Kingdom', currency: 'GBP' },
  { value: 'US', label: 'United States', currency: 'USD' },
  { value: 'DE', label: 'Germany', currency: 'EUR' },
  { value: 'IN', label: 'India', currency: 'INR' },
  { value: 'JP', label: 'Japan', currency: 'JPY' },
];
const CURRENCIES = ['GBP', 'USD', 'EUR', 'INR', 'JPY'];

const practiceDigits = () => String(Math.floor(Math.random() * 90) + 10);

/**
 * The practice payout provider's hosted page (what Trolley's Recipient Widget
 * would be). Everything is pre-filled with made-up values, and only the
 * country, currency, holder name and two digits are ever sent.
 */
export function FakePayoutSetup({ params }: PageProps) {
  const recipientRef = params.ref ?? '';
  const scope = usePrivateApi();
  const cache = useQueryClient();
  const page = useQuery(
    scope.query(['payouts', 'fake-page', recipientRef], (rpc, signal) =>
      rpc.payouts.fakeSetupPage.query({ recipientRef }, { signal }),
    ),
  );
  const [country, setCountry] = useState('GB');
  const [currency, setCurrency] = useState('GBP');
  const [holder, setHolder] = useState('Practice Account Holder');
  const [last2, setLast2] = useState(practiceDigits);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  if (page.isError) {
    return (
      <ErrorState
        title="This practice page is unavailable"
        message={describeProblem(page.error).message}
      />
    );
  }

  async function save() {
    setBusy(true);
    setProblem(null);
    try {
      await scope.rpc.payouts.fakeSetupSubmit.mutate({
        recipientRef,
        country,
        currency,
        accountHolder: holder,
        last2,
      });
      await cache.invalidateQueries({ queryKey: payoutStatusKey });
      const back = new URL(location.href).searchParams.get('return');
      const path =
        back === null ? undefined : safeReturnPath(new URL(back, location.origin).pathname);
      location.assign(path ?? '/payments');
    } catch (error) {
      setProblem(describeProblem(error).message);
      setBusy(false);
    }
  }

  return (
    <div className="flex w-full max-w-xl flex-col gap-4">
      <p
        role="note"
        className="rounded-lg bg-warning-tint text-warning-ink px-3 py-2 text-sm font-medium"
      >
        Demo only: nothing here is real. Practice payout setup, no real bank details. This page
        stands in for the payout provider&apos;s own secure form.
      </p>
      <Card title="Where should we send your pay?">
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <Field label="Country">
            <Select
              value={country}
              onChange={(event) => {
                const next = COUNTRIES.find(({ value }) => value === event.target.value);
                setCountry(event.target.value);
                if (next) setCurrency(next.currency);
              }}
              options={COUNTRIES.map(({ value, label }) => ({ value, label }))}
            />
          </Field>
          <Field label="Currency">
            <Select
              value={currency}
              onChange={(event) => setCurrency(event.target.value)}
              options={CURRENCIES.map((code) => ({ value: code, label: code }))}
            />
          </Field>
          <Field
            label="Account holder"
            hint='Practice only. A name containing "return" makes the bank send the payment back.'
          >
            <Input
              value={holder}
              onChange={(event) => setHolder(event.target.value)}
              maxLength={100}
            />
          </Field>
          <Field
            label="Account number"
            hint="A made-up practice account. Only the last two digits are kept."
          >
            <div className="flex items-center gap-2">
              <Input value={`•••• •••• ${last2}`} readOnly aria-readonly="true" />
              <Button type="button" onClick={() => setLast2(practiceDigits())}>
                Another
              </Button>
            </div>
          </Field>
          {page.data?.method != null && (
            <p className="text-sm text-ink-muted">
              On file now: <Badge>•• {page.data.method.last2}</Badge> {page.data.method.currency}
            </p>
          )}
          {problem !== null && <p role="alert">{problem}</p>}
          <div>
            <Button type="submit" variant="primary" disabled={busy || page.data === undefined}>
              Save practice details
            </Button>
          </div>
        </form>
      </Card>
    </div>
  );
}
