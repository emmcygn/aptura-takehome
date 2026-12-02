import type { Requirement } from './talent-types';

/* The rules being edited. They're only ever kept in memory. */

export type Importance = 'required' | 'preferred';
export type TaggedRule = { id: string; tag: string; importance: Importance };

export type Draft = {
  skills: TaggedRule[];
  domains: TaggedRule[];
  /** Typed text, so a half-typed number is never lost. Empty means no minimum. */
  hours: string;
  hoursId: string;
};

export const MAX_RULES = 30;

export function newId(): string {
  // `randomUUID` only works on secure pages, but `getRandomValues` works on all of them.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The same cleaning as the API: lower case, trimmed, single spaces. */
export const cleanTag = (value: string) =>
  value.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ');

export function toDraft(items: readonly Requirement[]): Draft {
  const draft: Draft = { skills: [], domains: [], hours: '', hoursId: newId() };
  for (const item of items) {
    if (item.kind === 'min_weekly_hours') {
      Object.assign(draft, { hours: String(item.value), hoursId: item.id });
    } else {
      const { id, tag, importance } = item;
      draft[item.kind === 'skill' ? 'skills' : 'domains'].push({ id, tag, importance });
    }
  }
  return draft;
}

export const ruleCount = (draft: Draft) =>
  draft.skills.length + draft.domains.length + (draft.hours.trim() === '' ? 0 : 1);

export type Built =
  { ok: true; items: Requirement[] } | { ok: false; errors: { hours?: string; count?: string } };

export function toItems(draft: Draft): Built {
  const errors: { hours?: string; count?: string } = {};
  const typed = draft.hours.trim();
  const hours = /^\d{1,2}$/.test(typed) ? Number(typed) : 0;
  if (typed !== '' && (hours < 1 || hours > 80)) {
    errors.hours = 'Enter a whole number from 1 to 80, or leave it empty.';
  }
  if (ruleCount(draft) > MAX_RULES) errors.count = `A project can have up to ${MAX_RULES} rules.`;
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    items: [
      ...draft.skills.map((rule) => ({ kind: 'skill' as const, ...rule })),
      ...draft.domains.map((rule) => ({ kind: 'domain' as const, ...rule })),
      ...(typed === ''
        ? []
        : [{ id: draft.hoursId, kind: 'min_weekly_hours' as const, value: hours }]),
    ],
  };
}

/** A stable text for comparing two lists of rules, whatever order they are in. */
export const fingerprint = (items: readonly Requirement[]) =>
  JSON.stringify(
    [...items]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((item) => Object.entries(item).sort(([a], [b]) => a.localeCompare(b))),
  );

/** Plain sentences for a list of rules. */
export function summarise(items: readonly Requirement[]): string[] {
  const lines = (['skill', 'domain'] as const).flatMap((kind) => {
    const tags = items.flatMap((item) =>
      item.kind === kind ? [`${item.tag} (${item.importance})`] : [],
    );
    return tags.length === 0
      ? []
      : [`${kind === 'skill' ? 'Skills' : 'Fields'}: ${tags.join(', ')}`];
  });
  for (const item of items) {
    if (item.kind === 'min_weekly_hours') {
      lines.push(`Minimum hours available for ranking each week: ${item.value}`);
    }
  }
  return lines.length > 0 ? lines : ['No rules'];
}
