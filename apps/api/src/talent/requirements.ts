import { z } from 'zod';
import { tagSchema } from './types.js';

const id = z.uuid();

/** One rule for a project. Skills and domains affect the score and never exclude anyone. */
export const requirementSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    id,
    kind: z.literal('skill'),
    tag: tagSchema,
    importance: z.enum(['required', 'preferred']),
  }),
  z.strictObject({
    id,
    kind: z.literal('domain'),
    tag: tagSchema,
    importance: z.enum(['required', 'preferred']),
  }),
  z.strictObject({ id, kind: z.literal('min_weekly_hours'), value: z.int().min(1).max(80) }),
]);
export type Requirement = z.infer<typeof requirementSchema>;

/**
 * A target for the score, which never excludes anyone. Only the scoring
 * supports it so far, so it can't be saved, and saved rules with one are refused.
 */
export interface YearsTarget {
  id: string;
  kind: 'min_years';
  value: number;
}

/** The whole saved list: at most 30, no repeats, and one of each numeric rule. */
export const requirementsSchema = z
  .array(requirementSchema)
  .max(30)
  .superRefine((items, ctx) => {
    const ids = new Set<string>();
    const keys = new Set<string>();
    items.forEach((item, index) => {
      const key = 'tag' in item ? `${item.kind}:${item.tag}` : item.kind;
      if (ids.has(item.id) || keys.has(key)) {
        ctx.addIssue({ code: 'custom', path: [index], message: 'repeated rule' });
      }
      ids.add(item.id);
      keys.add(key);
    });
  });

/** With no saved rules, a project's own tags are all required. `ids` must be stable. */
export function defaultRequirements(
  project: { requiredSkills: readonly string[]; requiredDomains: readonly string[] },
  idFor: (kind: 'skill' | 'domain', tag: string) => string,
): Requirement[] {
  const rule = (kind: 'skill' | 'domain') => (tag: string) => ({
    id: idFor(kind, tag),
    kind,
    tag,
    importance: 'required' as const,
  });
  return [
    ...[...new Set(project.requiredSkills)].sort().map(rule('skill')),
    ...[...new Set(project.requiredDomains)].sort().map(rule('domain')),
  ];
}
