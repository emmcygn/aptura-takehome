import {
  Button,
  Card,
  ErrorState,
  formatAmount,
  formatDate,
  Loading,
  TextSkeleton,
} from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import type { PageProps } from '../../pages';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import { PAYOUT_LABELS } from './payout-api';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Placeholder company details until the real ones are set (shared wording with emails). */
const COMPANY = 'Aptura Ltd (placeholder), company no. TBC';
const COMPANY_ADDRESS = '1 Example Street, London EC1A 1AA (placeholder address)';

/**
 * A printable practice invoice. It claims nothing it can't back (C14, C39): no
 * self-billing agreement has been signed, and the expert's VAT status isn't recorded.
 */
export default function InvoicePage({ params }: PageProps) {
  const invoiceId = params.invoiceId ?? '';
  const scope = usePrivateApi();
  const invoice = useQuery({
    ...scope.query(['payouts', 'invoice', invoiceId], (rpc, signal) =>
      rpc.payouts.myInvoice.query({ invoiceId }, { signal }),
    ),
    enabled: UUID.test(invoiceId),
  });
  if (!UUID.test(invoiceId) || invoice.isError) {
    return (
      <ErrorState
        title="Could not load this invoice"
        message={
          invoice.isError ? describeProblem(invoice.error).message : 'This invoice does not exist.'
        }
      />
    );
  }
  const data = invoice.data;
  if (data === undefined) {
    return (
      <Loading label="Loading the invoice…">
        <TextSkeleton />
      </Loading>
    );
  }
  return (
    <div className="flex w-full max-w-3xl flex-col gap-4">
      <Card>
        <article className="flex flex-col gap-5" aria-label={`Invoice ${data.number}`}>
          {/* Shown on screen and on paper: a printed copy must not pass as a real invoice. */}
          <p
            role="note"
            className="rounded-md border border-line bg-info-tint p-3 text-sm font-semibold text-info-ink print:border-ink print:bg-transparent print:text-ink"
          >
            Practice: not a tax document. Demo only: nothing here is real.
          </p>
          <header className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <p className="text-sm font-semibold tracking-[0.12em]">PRACTICE INVOICE</p>
              <h2 className="font-heading text-2xl">{data.number}</h2>
              <p className="text-sm text-ink-muted">
                Issued {formatDate(data.issuedAt, { timeZone: 'UTC' })}
              </p>
            </div>
            <p className="font-semibold">{PAYOUT_LABELS[data.payoutStatus]}</p>
          </header>
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <p className="text-sm text-ink-muted">Supplier (you)</p>
              <p>{data.expertName}</p>
              <p className="text-sm">VAT: not registered (demo)</p>
            </div>
            <div>
              <p className="text-sm text-ink-muted">Customer (issued by)</p>
              <p>{COMPANY}</p>
              <p className="text-sm">{COMPANY_ADDRESS}</p>
            </div>
          </div>
          <table className="w-full text-left">
            <thead className="text-sm text-ink-muted">
              <tr>
                <th className="py-1 font-normal">Description</th>
                <th className="py-1 font-normal">Quantity</th>
                <th className="py-1 font-normal">Rate</th>
                <th className="py-1 text-right font-normal">Amount</th>
              </tr>
            </thead>
            <tbody>
              {data.lineItems.map((line, index) => (
                <tr key={index} className="border-t border-line">
                  <td className="py-2">
                    {line.description}
                    <span className="block text-sm text-ink-muted">{data.projectName}</span>
                  </td>
                  <td className="py-2">
                    {line.quantity} {line.unit === 'hour' ? 'h' : line.unit}
                  </td>
                  <td className="py-2">{formatAmount(line.unitAmountMinor, data.currency)}</td>
                  <td className="py-2 text-right">
                    {formatAmount(line.amountMinor, data.currency)}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t border-line font-semibold">
                <td className="py-2" colSpan={3}>
                  Total ({data.currency})
                </td>
                <td className="py-2 text-right">{formatAmount(data.totalMinor, data.currency)}</td>
              </tr>
            </tfoot>
          </table>
          <dl className="grid gap-1 text-sm text-ink-muted sm:grid-cols-[auto_1fr] sm:gap-x-4">
            <dt>Self-billing agreement</dt>
            <dd>Pending. None has been signed, so this is not a self-billed invoice.</dd>
            <dt>VAT</dt>
            <dd>Not charged. Your VAT status is not recorded (demo).</dd>
            <dt>Currency</dt>
            <dd>Your agreed currency ({data.currency}). No conversion.</dd>
          </dl>
        </article>
      </Card>
      <div className="print:hidden">
        <Button onClick={() => window.print()}>Print or save as PDF</Button>
      </div>
    </div>
  );
}
