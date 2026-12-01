import { Button, Dialog, Field, Form, Textarea, useToast } from '@aptura/ui';
import { useEffect, useRef, useState } from 'react';

type Person = { id: string; name: string };
export type SavedDecline = { person: Person; reason: string; note: string };

async function saveDecline(decline: SavedDecline): Promise<SavedDecline> {
  await new Promise((resolve) => setTimeout(resolve, 800));
  return decline;
}

/**
 * Two separate fields, built only from shared pieces: a reason the expert sees, and a private note.
 * The caller sets `key` to the record's id, so each record starts with a fresh dialog.
 */
export function DeclineDialog({
  person,
  onClose,
  onSaved,
}: {
  person: Person;
  onClose: () => void;
  onSaved: (decline: SavedDecline) => void;
}) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const open = useRef(false);

  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);

  const close = (): void => {
    if (!busy) onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={close}
      title={`Decline ${person.name}?`}
      description="They will get an email with your reason. Your note stays private."
    >
      <Form
        onSubmit={async (data) => {
          const reasonValue = data.get('reason');
          const noteValue = data.get('note');
          const reason = typeof reasonValue === 'string' ? reasonValue.trim() : '';
          const note = typeof noteValue === 'string' ? noteValue.trim() : '';
          setError(reason === '' ? 'Enter a reason to share with the expert.' : undefined);
          if (reason === '') return;
          setBusy(true);
          const saved = await saveDecline({ person, reason, note });
          if (!open.current) return;
          onSaved(saved);
          toast({ title: `${person.name} declined` });
          onClose();
        }}
      >
        <Field label="Reason" hint="The expert will see this." error={error} required>
          <Textarea name="reason" rows={3} readOnly={busy} />
        </Field>
        <Field label="Private note" hint="Only the ops team can see this." optional>
          <Textarea name="note" rows={2} readOnly={busy} />
        </Field>
        <div className="flex flex-wrap justify-end gap-2">
          <Button aria-disabled={busy} onClick={close}>
            Cancel
          </Button>
          <Button type="submit" variant="danger" loadingLabel="Declining…">
            Decline
          </Button>
        </div>
      </Form>
    </Dialog>
  );
}
