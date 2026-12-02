import {
  ActionRow,
  Badge,
  Button,
  Card,
  ConfirmDialog,
  DataTable,
  Dialog,
  Field,
  Input,
  Select,
} from '@aptura/ui';
import type { BadgeTone } from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import { at } from './sourcing-ui';

/*
 * Partner keys on the Sources page: one table per source, a create dialog, a
 * dialog that shows the secret once, revoke, and a copy-paste "how to push"
 * with placeholders. The secret lives only in this component's state until
 * the dialog closes; it is never cached, stored or sent anywhere else.
 */

type Source = { source: string; label: string };
type Created = { keyId: string; source: string; name: string; secret: string };

const STATE_TONE: Record<string, BadgeTone> = {
  active: 'success',
  revoked: 'danger',
  expired: 'neutral',
};

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      size="sm"
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => setCopied(true));
      }}
    >
      {copied ? 'Copied' : label}
    </Button>
  );
}

function Snippet({ label, text }: { label: string; text: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <h4 className="font-medium">{label}</h4>
        <CopyButton text={text} label={`Copy ${label.toLowerCase()}`} />
      </div>
      <pre
        aria-label={label}
        className="overflow-x-auto rounded-md border border-line bg-hover p-3 text-[0.8125rem]"
      >
        {text}
      </pre>
    </div>
  );
}

/** Placeholders only: never a real key ID, secret or address. */
function howToPush(source: string, format: 'json' | 'csv') {
  const file = `examples/intake/${source}.${format}`;
  const cli = [
    '# The key ID is public; the secret was shown once when the key was made.',
    'export APTURA_INTAKE_KEY_ID=ik_your_key_id',
    '# Paste the secret at the prompt, so it stays out of your shell history.',
    'read -rs APTURA_INTAKE_KEY_SECRET && export APTURA_INTAKE_KEY_SECRET',
    '',
    `pnpm intake:push --source ${source} --file ${file} --dry-run`,
    `pnpm intake:push --source ${source} --file ${file} --url https://api.example.com`,
  ].join('\n');
  const curl = [
    `BODY='{"schemaVersion":1,"records":[{"sourceRecordId":"your-id-1","payload":{"…":"…"}}]}'`,
    'TS=$(date +%s)',
    `SIG=$(printf '%s.%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac "$APTURA_INTAKE_KEY_SECRET" -hex | sed 's/^.* //')`,
    `curl -sS -X POST "https://api.example.com/api/intake/v1/${source}" \\`,
    `  -H 'content-type: application/json' \\`,
    `  -H "x-aptura-key-id: $APTURA_INTAKE_KEY_ID" \\`,
    `  -H "x-aptura-timestamp: $TS" \\`,
    `  -H "x-aptura-signature: v1=$SIG" \\`,
    `  --data-binary "$BODY"`,
  ].join('\n');
  return { cli, curl };
}

export function PartnerKeys({
  sources,
}: {
  sources: readonly (Source & { format: 'json' | 'csv' })[];
}) {
  const scope = usePrivateApi();
  const keys = useQuery(
    scope.query(['intake', 'keys'], (rpc, signal) =>
      rpc.outreach.intake.keys.query(undefined, { signal }),
    ),
  );
  const [creating, setCreating] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [expires, setExpires] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [created, setCreated] = useState<Created | null>(null);
  const [revoking, setRevoking] = useState<{ id: string; keyId: string; name: string } | null>(
    null,
  );
  const [notice, setNotice] = useState<string | null>(null);
  const [snippetSource, setSnippetSource] = useState('webhook');

  const labelOf = (source: string) => sources.find((item) => item.source === source)?.label;

  async function create() {
    if (creating === null) return;
    setBusy(true);
    setProblem(null);
    try {
      // End of the chosen day, in the browser's time zone.
      const expiresAt = expires === '' ? null : new Date(`${expires}T23:59:59`).toISOString();
      const result = await scope.rpc.outreach.intake.createKey.mutate({
        source: creating as 'webhook',
        name,
        expiresAt,
      });
      setCreating(null);
      setName('');
      setExpires('');
      setCreated({
        keyId: result.key.keyId,
        source: result.key.source,
        name: result.key.name,
        secret: result.secret,
      });
      await keys.refetch();
    } catch (error) {
      setProblem(describeProblem(error).message);
    } finally {
      setBusy(false);
    }
  }

  const snippet = howToPush(
    snippetSource,
    sources.find((item) => item.source === snippetSource)?.format ?? 'json',
  );

  return (
    <Card className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <h2 className="font-heading text-xl">Partner keys</h2>
        <p>
          A partner or sourcing agent pushes records with its own key: a public key ID and a secret
          that signs each request. Give each partner its own key. To rotate, make a new key, let the
          partner switch, then revoke the old one; a revoked key is refused on its next request.
        </p>
      </div>
      {notice && <p role="status">{notice}</p>}
      {keys.isError && <p role="alert">{describeProblem(keys.error).message}</p>}

      {sources.map((source) => {
        const rows = (keys.data ?? []).filter((key) => key.source === source.source);
        return (
          <section key={source.source} className="flex min-w-0 flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-medium">{source.label}</h3>
              <Button
                size="sm"
                onClick={() => {
                  setProblem(null);
                  setCreating(source.source);
                }}
              >
                Create key for {source.label}
              </Button>
            </div>
            <DataTable
              label={`Keys for ${source.label}`}
              rows={rows}
              status={keys.isPending ? 'loading' : 'ready'}
              empty={{ title: 'No keys yet.' }}
              getRowId={(row) => row.id}
              getRowLabel={(row) => row.name}
              columns={[
                { id: 'name', header: 'Name', cell: (row) => row.name },
                {
                  id: 'key',
                  header: 'Key ID',
                  cell: (row) => (
                    <span className="font-mono text-[0.8125rem]">
                      {row.keyId} · …{row.secretHint}
                    </span>
                  ),
                },
                {
                  id: 'state',
                  header: 'State',
                  cell: (row) => (
                    <Badge tone={STATE_TONE[row.state] ?? 'neutral'}>{row.state}</Badge>
                  ),
                },
                {
                  id: 'expires',
                  header: 'Expires',
                  cell: (row) => (row.expiresAt ? at(String(row.expiresAt)) : 'Never'),
                },
                {
                  id: 'last',
                  header: 'Last used',
                  cell: (row) => (row.lastUsedAt ? at(String(row.lastUsedAt)) : 'Never'),
                },
                {
                  id: 'count',
                  header: 'Requests',
                  align: 'right',
                  cell: (row) => row.requestCount,
                },
                {
                  id: 'actions',
                  header: 'Actions',
                  cell: (row) =>
                    row.state === 'active' ? (
                      <Button
                        size="sm"
                        onClick={() =>
                          setRevoking({ id: row.id, keyId: row.keyId, name: row.name })
                        }
                      >
                        Revoke {row.name}
                      </Button>
                    ) : (
                      '—'
                    ),
                },
              ]}
            />
          </section>
        );
      })}

      <section className="flex min-w-0 flex-col gap-3 border-t border-line pt-4">
        <h3 className="font-medium">How to push</h3>
        <p>
          The CLI checks the file locally with the gate&apos;s own rules, splits it into requests of
          at most 100 records and 256 kB, signs each one, and prints accepted, quarantined (with
          reason codes), duplicate and merged counts. It exits non-zero if anything is refused.
          Replace the placeholders; never paste a real secret into a ticket or chat.
        </p>
        <Field label="Snippet for source">
          <Select
            value={snippetSource}
            onChange={(event) => setSnippetSource(event.target.value)}
            options={sources.map((item) => ({ value: item.source, label: item.label }))}
          />
        </Field>
        <Snippet label="CLI" text={snippet.cli} />
        <Snippet label="curl" text={snippet.curl} />
      </section>

      <Dialog
        open={creating !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setCreating(null);
        }}
        title={`New key for ${labelOf(creating ?? '') ?? ''}`}
        description="The secret is shown once, right after you create the key."
        footer={
          <ActionRow align="end">
            <Button onClick={() => setCreating(null)} disabled={busy}>
              Cancel
            </Button>
            <Button
              variant="primary"
              loading={busy}
              disabled={name.trim() === ''}
              onClick={() => void create()}
            >
              Create key
            </Button>
          </ActionRow>
        }
      >
        <div className="flex flex-col gap-3">
          <Field label="Key name" hint="Who it is for, e.g. the partner and the month.">
            <Input value={name} maxLength={80} onChange={(event) => setName(event.target.value)} />
          </Field>
          <Field label="Expires on (optional)">
            <Input
              type="date"
              value={expires}
              onChange={(event) => setExpires(event.target.value)}
            />
          </Field>
          {problem && <p role="alert">{problem}</p>}
        </div>
      </Dialog>

      <Dialog
        open={created !== null}
        onOpenChange={(open) => {
          if (!open) setCreated(null);
        }}
        title="Copy the secret now"
        description="This is the only time the secret is shown. Aptura keeps it encrypted and cannot show it again; if it is lost, make a new key and revoke this one."
        footer={
          <div className="flex justify-end">
            <Button variant="primary" onClick={() => setCreated(null)}>
              I have saved the secret
            </Button>
          </div>
        }
      >
        {created && (
          <div className="flex flex-col gap-3">
            <p>
              {created.name} · {labelOf(created.source)}
            </p>
            <Field label="Key ID">
              <Input readOnly value={created.keyId} className="font-mono" />
            </Field>
            <Field label="Secret">
              <Input readOnly value={created.secret} className="font-mono" />
            </Field>
            <div className="flex gap-2">
              <CopyButton text={created.keyId} label="Copy key ID" />
              <CopyButton text={created.secret} label="Copy secret" />
            </div>
          </div>
        )}
      </Dialog>

      <ConfirmDialog
        open={revoking !== null}
        onOpenChange={(open) => {
          if (!open) setRevoking(null);
        }}
        title={`Revoke ${revoking?.name ?? 'this key'}?`}
        description={`Requests signed with ${revoking?.keyId ?? 'this key'} will be refused from now on. This cannot be undone; make a new key if the partner still needs access.`}
        confirmLabel="Revoke key"
        tone="danger"
        onConfirm={async () => {
          if (revoking === null) return;
          const result = await scope.rpc.outreach.intake.revokeKey.mutate({ id: revoking.id });
          setNotice(
            result.status === 'revoked'
              ? `Revoked ${result.key.name}.`
              : `${result.key.name} was already revoked.`,
          );
          await keys.refetch();
        }}
        getErrorMessage={(error) => describeProblem(error).message}
      />
    </Card>
  );
}
