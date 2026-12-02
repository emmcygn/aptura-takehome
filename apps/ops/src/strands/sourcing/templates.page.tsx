import { Button, Card, Field, Input, Select, Textarea } from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import { PROBLEM_LABELS, SequencesGate } from './sequences-ui';

/*
 * The email template builder. Ops composes an email from fixed blocks; the API
 * validates, sanitises and renders it, so the preview is exactly what is saved.
 * Every save is a new version; a version a sequence has sent never changes.
 */

type Block =
  | { kind: 'heading'; text: string }
  | { kind: 'text'; text: string }
  | { kind: 'button'; label: string; url: string }
  | { kind: 'divider' }
  | { kind: 'image'; url: string; alt: string }
  | { kind: 'footer' };
type Kind = Block['kind'];

const NEW_BLOCK: Record<Kind, Block> = {
  heading: { kind: 'heading', text: 'A short heading' },
  text: { kind: 'text', text: 'Hi {{firstName}},' },
  button: { kind: 'button', label: 'Create my expert profile', url: '{{inviteLink}}' },
  divider: { kind: 'divider' },
  image: { kind: 'image', url: 'https://', alt: 'Describe the image' },
  footer: { kind: 'footer' },
};
const KIND_LABELS: Record<Kind, string> = {
  heading: 'Heading',
  text: 'Text',
  button: 'Button',
  divider: 'Divider',
  image: 'Image',
  footer: 'Footer',
};
const STARTER: Block[] = [
  { kind: 'text', text: 'Hi {{firstName}},\n\nYour work ({{headline}}) stood out to us.' },
  NEW_BLOCK.button,
  NEW_BLOCK.footer,
];

export default function TemplatesPage() {
  return (
    <SequencesGate>
      <Templates />
    </SequencesGate>
  );
}

function Templates() {
  const scope = usePrivateApi();
  const list = useQuery(
    scope.query(['sourcing', 'builder-templates'], (rpc, signal) =>
      rpc.sequences.templates.query(undefined, { signal }),
    ),
  );
  const [editing, setEditing] = useState<{ id?: string; key: number }>({ key: 0 });
  const [catalogKey, setCatalogKey] = useState('');
  const catalog = list.data?.catalog.find(({ key }) => key === catalogKey);

  async function open(templateId: string) {
    setEditing({ id: templateId, key: Date.now() });
  }

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <p>
        Build outreach emails from blocks. The server checks every variable against a fixed list,
        refuses HTML and scripts, and renders the email and its plain-text version. Saving makes a
        new version; versions already sent never change.
      </p>
      <div className="grid gap-4 lg:grid-cols-[18rem_1fr]">
        <Card className="flex flex-col gap-3">
          <h2 className="font-heading text-xl">Builder templates</h2>
          <Button onClick={() => setEditing({ key: Date.now() })}>New template</Button>
          {list.isError && <p role="alert">{describeProblem(list.error).message}</p>}
          <ul className="flex flex-col gap-1">
            {(list.data?.builder ?? []).map((row) => (
              <li key={row.id}>
                <Button variant="ghost" onClick={() => void open(row.id)}>
                  {row.name} (v{row.version})
                </Button>
              </li>
            ))}
          </ul>
          <h2 className="font-heading text-xl">Code-defined templates</h2>
          <p className="text-sm text-ink-muted">
            The seven system emails. Read-only here: their code rendering stays the default.
          </p>
          <Field label="View a code-defined template">
            <Select
              value={catalogKey}
              placeholder="Pick one"
              onChange={(event) => setCatalogKey(event.target.value)}
              options={(list.data?.catalog ?? []).map(({ key }) => ({ value: key, label: key }))}
            />
          </Field>
        </Card>
        {catalog ? (
          <Card className="flex flex-col gap-3">
            <h2 className="font-heading text-xl">{catalog.key}</h2>
            <p>
              <strong>Subject:</strong> {catalog.subject}
            </p>
            <Preview html={catalog.html} text={catalog.text} />
            <Button onClick={() => setCatalogKey('')}>Back to the editor</Button>
          </Card>
        ) : (
          <Editor key={editing.key} templateId={editing.id} onSaved={() => void list.refetch()} />
        )}
      </div>
    </div>
  );
}

function Editor({ templateId, onSaved }: { templateId?: string; onSaved: () => void }) {
  const scope = usePrivateApi();
  const [id, setId] = useState(templateId);
  const [name, setName] = useState('');
  const [subject, setSubject] = useState('{{firstName}}, paid expert review work');
  const [blocks, setBlocks] = useState<Block[]>(STARTER);
  const [versionId, setVersionId] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);

  const loaded = useQuery({
    ...scope.query(['sourcing', 'builder-template', templateId ?? 'new'], (rpc, signal) =>
      rpc.sequences.template.query({ templateId: templateId ?? '' }, { signal }),
    ),
    enabled: templateId !== undefined,
  });
  useEffect(() => {
    const latest = loaded.data?.versions[0];
    if (loaded.data === undefined || latest === undefined) return;
    setName(loaded.data.name);
    setSubject(latest.subject);
    setBlocks(latest.blocks as Block[]);
    setVersionId(latest.id);
  }, [loaded.data]);

  // The live preview: rendered by the server, a moment after typing stops.
  const draft = JSON.stringify({ subject, blocks });
  const [debounced, setDebounced] = useState(draft);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(draft), 300);
    return () => clearTimeout(timer);
  }, [draft]);
  const complete = (value: { subject: string; blocks: Block[] }) =>
    value.subject.trim() !== '' &&
    value.blocks.length > 0 &&
    value.blocks.every((block) =>
      Object.values(block).every((field) => typeof field !== 'string' || field.trim() !== ''),
    );
  const parsed = JSON.parse(debounced) as { subject: string; blocks: Block[] };
  const preview = useQuery({
    ...scope.query(['sourcing', 'builder-preview', debounced], (rpc, signal) =>
      rpc.sequences.preview.query(parsed, { signal }),
    ),
    enabled: complete(parsed),
  });

  const update = (index: number, next: Block) =>
    setBlocks((current) => current.map((block, at) => (at === index ? next : block)));
  const move = (index: number, by: -1 | 1) =>
    setBlocks((current) => {
      const target = index + by;
      if (target < 0 || target >= current.length) return current;
      const copy = [...current];
      [copy[index], copy[target]] = [copy[target]!, copy[index]!];
      return copy;
    });

  async function save() {
    setSaving(true);
    setMessage(null);
    setProblems([]);
    try {
      const result = await scope.rpc.sequences.saveTemplate.mutate({
        ...(id === undefined ? {} : { templateId: id }),
        name,
        subject,
        blocks,
      });
      if (!result.ok) {
        setProblems(result.problems.map(describe));
        return;
      }
      setId(result.templateId);
      setVersionId(result.versionId);
      setMessage(`Saved version ${result.version}.`);
      onSaved();
    } catch (error) {
      setMessage(describeProblem(error).message);
    } finally {
      setSaving(false);
    }
  }

  async function testSend() {
    if (versionId === null) return;
    try {
      const result = await scope.rpc.sequences.testSend.mutate({ versionId });
      setMessage(
        result.queued
          ? 'Test email queued to the redirect inbox.'
          : result.reason === 'no_redirect'
            ? 'Test sends need EMAIL_REDIRECT_TO, the one inbox every email is redirected to.'
            : 'That version is unavailable.',
      );
    } catch (error) {
      setMessage(describeProblem(error).message);
    }
  }

  const livePreviewProblems = (preview.data?.problems ?? []).map(describe);
  return (
    <div className="grid min-w-0 gap-4 xl:grid-cols-2">
      <Card className="flex min-w-0 flex-col gap-3">
        <h2 className="font-heading text-xl">
          {id === undefined ? 'New template' : 'Edit template'}
        </h2>
        <Field label="Template name">
          <Input value={name} maxLength={100} onChange={(event) => setName(event.target.value)} />
        </Field>
        <Field label="Subject">
          <Input
            value={subject}
            maxLength={200}
            onChange={(event) => setSubject(event.target.value)}
          />
        </Field>
        <p className="text-sm text-ink-muted">
          Variables: {'{{firstName}}'}, {'{{fullName}}'}, {'{{headline}}'}, {'{{projectName}}'},{' '}
          {'{{inviteLink}}'}, {'{{unsubscribeLink}}'}, {'{{sourceLabel}}'}. Anything else is
          refused.
        </p>
        <ol className="flex flex-col gap-3">
          {blocks.map((block, index) => (
            <li key={index} className="flex flex-col gap-2 rounded-sm border border-line p-2">
              <div className="flex flex-wrap items-center gap-2">
                <strong>
                  {index + 1}. {KIND_LABELS[block.kind]}
                </strong>
                <Button
                  size="sm"
                  onClick={() => move(index, -1)}
                  aria-label={`Move block ${index + 1} up`}
                >
                  Up
                </Button>
                <Button
                  size="sm"
                  onClick={() => move(index, 1)}
                  aria-label={`Move block ${index + 1} down`}
                >
                  Down
                </Button>
                <Button
                  size="sm"
                  onClick={() => setBlocks((current) => current.filter((_, at) => at !== index))}
                  aria-label={`Remove block ${index + 1}`}
                >
                  Remove
                </Button>
              </div>
              <BlockFields block={block} index={index} onChange={(next) => update(index, next)} />
            </li>
          ))}
        </ol>
        <div className="flex flex-wrap gap-2">
          {(Object.keys(NEW_BLOCK) as Kind[]).map((kind) => (
            <Button
              key={kind}
              size="sm"
              onClick={() => setBlocks((current) => [...current, NEW_BLOCK[kind]])}
            >
              Add {KIND_LABELS[kind].toLowerCase()}
            </Button>
          ))}
        </div>
        {problems.length > 0 && (
          <ul role="alert">
            {problems.map((problem) => (
              <li key={problem}>{problem}</li>
            ))}
          </ul>
        )}
        <div className="flex flex-wrap gap-2">
          <Button
            variant="primary"
            loading={saving}
            disabled={name.trim() === '' || livePreviewProblems.length > 0}
            onClick={save}
          >
            Save new version
          </Button>
          <Button disabled={versionId === null} onClick={testSend}>
            Send test to the redirect inbox
          </Button>
        </div>
        {message && <p role="status">{message}</p>}
      </Card>
      <Card className="flex min-w-0 flex-col gap-3">
        <h2 className="font-heading text-xl">Preview</h2>
        {preview.isError && <p role="alert">{describeProblem(preview.error).message}</p>}
        {livePreviewProblems.length > 0 && (
          <ul role="alert" aria-label="Template problems">
            {livePreviewProblems.map((problem) => (
              <li key={problem}>{problem}</li>
            ))}
          </ul>
        )}
        {preview.data && (
          <>
            <p>
              <strong>Subject:</strong> {preview.data.subject}
            </p>
            <Preview html={preview.data.html} text={preview.data.text} />
          </>
        )}
      </Card>
    </div>
  );
}

function describe(problem: { block: number | null; reason: string; detail?: string | undefined }) {
  const where = problem.block === null ? 'Subject or template' : `Block ${problem.block + 1}`;
  const what = PROBLEM_LABELS[problem.reason] ?? problem.reason;
  return `${where}: ${what}${problem.detail ? ` ({{${problem.detail}}})` : ''}`;
}

function BlockFields({
  block,
  index,
  onChange,
}: {
  block: Block;
  index: number;
  onChange: (next: Block) => void;
}) {
  const label = (field: string) => `Block ${index + 1} ${field}`;
  switch (block.kind) {
    case 'heading':
      return (
        <Field label={label('heading')}>
          <Input
            value={block.text}
            maxLength={150}
            onChange={(e) => onChange({ ...block, text: e.target.value })}
          />
        </Field>
      );
    case 'text':
      return (
        <Field label={label('text')}>
          <Textarea
            value={block.text}
            maxLength={2000}
            rows={4}
            onChange={(e) => onChange({ ...block, text: e.target.value })}
          />
        </Field>
      );
    case 'button':
      return (
        <>
          <Field label={label('button label')}>
            <Input
              value={block.label}
              maxLength={60}
              onChange={(e) => onChange({ ...block, label: e.target.value })}
            />
          </Field>
          <Field label={label('button link')}>
            <Input
              value={block.url}
              maxLength={500}
              onChange={(e) => onChange({ ...block, url: e.target.value })}
            />
          </Field>
        </>
      );
    case 'image':
      return (
        <>
          <Field label={label('image URL (https)')}>
            <Input
              value={block.url}
              maxLength={500}
              onChange={(e) => onChange({ ...block, url: e.target.value })}
            />
          </Field>
          <Field label={label('image description')}>
            <Input
              value={block.alt}
              maxLength={150}
              onChange={(e) => onChange({ ...block, alt: e.target.value })}
            />
          </Field>
        </>
      );
    case 'divider':
      return <p className="text-sm text-ink-muted">A thin line.</p>;
    case 'footer':
      return (
        <p className="text-sm text-ink-muted">
          Postal address, where we found their details, and the unsubscribe link. Required, last.
        </p>
      );
  }
}

/** The server-rendered email at desktop and phone widths, in sandboxed frames with no scripts. */
function Preview({ html, text }: { html: string; text: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex min-w-0 flex-wrap gap-3 overflow-x-auto">
        <figure className="flex flex-col gap-1">
          <figcaption className="text-sm text-ink-muted">Desktop (600px)</figcaption>
          <iframe
            title="Desktop preview"
            sandbox=""
            srcDoc={html}
            className="h-[28rem] w-[640px] max-w-none rounded-sm border border-line bg-white"
          />
        </figure>
        <figure className="flex flex-col gap-1">
          <figcaption className="text-sm text-ink-muted">Mobile (375px)</figcaption>
          <iframe
            title="Mobile preview"
            sandbox=""
            srcDoc={html}
            className="h-[28rem] w-[375px] max-w-none rounded-sm border border-line bg-white"
          />
        </figure>
      </div>
      <h3 className="font-heading text-lg">Plain-text version</h3>
      <pre
        aria-label="Plain-text version"
        className="whitespace-pre-wrap rounded-sm border border-line p-2 text-sm"
      >
        {text}
      </pre>
    </div>
  );
}
