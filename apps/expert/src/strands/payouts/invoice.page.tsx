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

/** A printable self-billing invoice. Made-up company details: this is a demo. */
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
          <header className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <p className="text-sm font-semibold tracking-[0.12em]">SELF-BILLING INVOICE</p>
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
              <p className="text-sm">Not VAT registered</p>
            </div>
            <div>
              <p className="text-sm text-ink-muted">Customer (issued by)</p>
              <p>Aptura Demo Ltd</p>
              <p className="text-sm">1 Example Street, London, EX1 1AA (made-up)</p>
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
          <p className="text-sm text-ink-muted">
            This invoice was issued by the customer under a self-billing agreement. The supplier
            agrees not to issue their own invoice for this work. If you register for VAT, tell us so
            we can add your VAT number.
          </p>
        </article>
      </Card>
      <div className="print:hidden">
        <Button onClick={() => window.print()}>Print or save as PDF</Button>
      </div>
    </div>
  );
}
