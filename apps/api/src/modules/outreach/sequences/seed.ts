import {
  outreachBuilderTemplates,
  outreachBuilderTemplateVersions,
  outreachSequences,
  outreachSequenceSteps,
  type Db,
} from '@aptura/db';
import { eq } from 'drizzle-orm';
import { retryableTransaction } from '../../../core/transaction.js';
import { renderBlocks, validateTemplate, type Block } from './blocks.js';

/*
 * One made-up sequence for the demo, seeded only with OUTREACH_SEQUENCES=on:
 * three builder templates sent on day 0, day 3 and day 7, quiet from 21:00 to
 * 08:00 in the person's time zone. Repeat-safe: it does nothing once it exists.
 */

export const SEED_SEQUENCE_NAME = 'Oncology reviewers (demo, 3 steps)';

const footer: Block = { kind: 'footer' };
const invite: Block = { kind: 'button', label: 'Create my expert profile', url: '{{inviteLink}}' };

export const SEED_TEMPLATES: {
  name: string;
  subject: string;
  blocks: Block[];
  delayDays: number;
}[] = [
  {
    name: 'Demo: first touch',
    subject: '{{firstName}}, paid expert review work that fits your background',
    delayDays: 0,
    blocks: [
      { kind: 'heading', text: 'Short, paid review projects' },
      {
        kind: 'text',
        text: 'Hi {{firstName}},\n\nI run expert sourcing at Aptura. We match clinicians and researchers with short, paid review projects, and your work ({{headline}}) stood out to us.',
      },
      invite,
      { kind: 'text', text: 'It takes about five minutes.' },
      footer,
    ],
  },
  {
    name: 'Demo: follow-up',
    subject: 'Following up, {{firstName}}',
    delayDays: 3,
    blocks: [
      {
        kind: 'text',
        text: 'Hi {{firstName}},\n\nA quick follow-up in case my last email got buried. Reviewers in your area usually spend two to four hours per project, on their own schedule.',
      },
      invite,
      footer,
    ],
  },
  {
    name: 'Demo: last note',
    subject: 'Last note from Aptura',
    delayDays: 4,
    blocks: [
      {
        kind: 'text',
        text: 'Hi {{firstName}},\n\nThis is my last email about this. If the timing is wrong, no problem: your invite link stays open.',
      },
      { kind: 'divider' },
      invite,
      footer,
    ],
  },
];

export async function seedSequences(db: Db): Promise<void> {
  await retryableTransaction(db, async (tx) => {
    const [existing] = await tx
      .select({ id: outreachSequences.id })
      .from(outreachSequences)
      .where(eq(outreachSequences.name, SEED_SEQUENCE_NAME));
    if (existing !== undefined) return;
    const versionIds: string[] = [];
    for (const seed of SEED_TEMPLATES) {
      if (validateTemplate(seed.subject, seed.blocks).length > 0) {
        throw new Error(`seed template is invalid: ${seed.name}`);
      }
      const [template] = await tx
        .insert(outreachBuilderTemplates)
        .values({ name: seed.name })
        .onConflictDoNothing()
        .returning({ id: outreachBuilderTemplates.id });
      const templateId =
        template?.id ??
        (
          await tx
            .select({ id: outreachBuilderTemplates.id })
            .from(outreachBuilderTemplates)
            .where(eq(outreachBuilderTemplates.name, seed.name))
        )[0]?.id;
      if (templateId === undefined) throw new Error('seed template missing');
      const rendered = renderBlocks(seed.blocks);
      const [version] = await tx
        .insert(outreachBuilderTemplateVersions)
        .values({ templateId, version: 1, subject: seed.subject, blocks: seed.blocks, ...rendered })
        .onConflictDoNothing()
        .returning({ id: outreachBuilderTemplateVersions.id });
      const versionId =
        version?.id ??
        (
          await tx
            .select({ id: outreachBuilderTemplateVersions.id })
            .from(outreachBuilderTemplateVersions)
            .where(eq(outreachBuilderTemplateVersions.templateId, templateId))
            .limit(1)
        )[0]?.id;
      if (versionId === undefined) throw new Error('seed template version missing');
      versionIds.push(versionId);
    }
    const [sequence] = await tx
      .insert(outreachSequences)
      .values({ name: SEED_SEQUENCE_NAME, maxSteps: 3, quietStartHour: 21, quietEndHour: 8 })
      .returning({ id: outreachSequences.id });
    if (sequence === undefined) throw new Error('seed sequence insert returned no row');
    await tx.insert(outreachSequenceSteps).values(
      SEED_TEMPLATES.map((seed, index) => ({
        sequenceId: sequence.id,
        position: index + 1,
        templateVersionId: versionIds[index] ?? '',
        delayDays: seed.delayDays,
      })),
    );
  });
}
