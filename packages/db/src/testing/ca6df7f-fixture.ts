import { sql } from 'drizzle-orm';
import type { Db } from '../client.js';
import { newId } from '../ids.js';

export const CA6DF7F_ROW_COUNTS = {
  application_steps: 1,
  applications: 1,
  assessment_attempts: 1,
  assessment_versions: 1,
  assessments: 1,
  contract_template_versions: 1,
  contract_templates: 1,
  contracts: 1,
  events: 1,
  expert_profiles: 2,
  expert_step_results: 1,
  files: 2,
  identity_verifications: 1,
  integrity_signals: 1,
  job_steps: 1,
  jobs: 1,
  notes: 1,
  notifications: 1,
  offers: 1,
  project_assignments: 1,
  projects: 1,
  sessions: 1,
  users: 3,
};

/** Populate the schema as it stood at 20261130203313_triggers_and_rules. */
export async function populateCa6df7f(db: Db): Promise<void> {
  const ops = newId();
  const expert = newId();
  const relatedExpert = newId();
  const cv = newId();
  const signedFile = newId();
  const project = newId();
  const job = newId();
  const assessment = newId();
  const assessmentVersion = newId();
  const jobStep = newId();
  const application = newId();
  const applicationStep = newId();
  const template = newId();
  const templateVersion = newId();
  const offer = newId();
  const event = newId();
  const at = '2026-11-29T10:00:00.123456Z';

  await db.transaction(async (tx) => {
    await tx.execute(sql`
      INSERT INTO public.users (id, role, email, password_hash, full_name)
      VALUES
        (${ops}, 'ops', 'ops@example.invalid', 'fixture', 'Historical Ops'),
        (${expert}, 'expert', 'expert@example.invalid', 'fixture', 'Historical Expert'),
        (${relatedExpert}, 'expert', 'related@example.invalid', 'fixture', 'Related Expert')
    `);
    await tx.execute(sql`
      INSERT INTO public.sessions (id, user_id, token_hash, expires_at, last_seen_at, created_at)
      VALUES (${newId()}, ${expert}, encode(sha256('historical-session-fixture'::bytea), 'hex'),
              '2026-12-29T10:00:00.123456Z', ${at}, ${at})
    `);
    await tx.execute(sql`
      INSERT INTO public.files (id, owner_user_id, kind, storage_key, content_type, size_bytes)
      VALUES
        (${cv}, ${expert}, 'cv', ${cv}, 'application/pdf', 100),
        (${signedFile}, ${expert}, 'contract', ${signedFile}, 'application/pdf', 200)
    `);
    await tx.execute(sql`
      UPDATE public.expert_profiles
      SET cv_file_id = ${cv}, hourly_rate_minor = 8500, rate_currency = 'USD'
      WHERE user_id = ${expert}
    `);
    await tx.execute(sql`
      INSERT INTO public.projects (id, name, status, created_by)
      VALUES (${project}, 'Historical pilot', 'active', ${ops})
    `);
    await tx.execute(sql`
      INSERT INTO public.jobs (
        id, project_id, title, description, status, published_at, created_by,
        rate_min_minor, rate_max_minor, rate_currency, updated_at
      )
      VALUES (
        ${job}, ${project}, 'Historical listing', 'Review pilot reports', 'published', ${at},
        ${ops}, 8500, 11500, 'USD', ${at}
      )
    `);
    await tx.execute(sql`
      INSERT INTO public.assessments (id, kind, title, status, created_by)
      VALUES (${assessment}, 'quiz', 'Historical quiz', 'active', ${ops})
    `);
    await tx.execute(sql`
      INSERT INTO public.assessment_versions (
        id, assessment_id, version, content, pass_score, max_attempts, published_at, created_by
      )
      VALUES (${assessmentVersion}, ${assessment}, 1, '{"questions":[]}', 70, 2, ${at}, ${ops})
    `);
    await tx.execute(sql`
      INSERT INTO public.job_steps (id, job_id, position, kind, assessment_id)
      VALUES (${jobStep}, ${job}, 1, 'assessment', ${assessment})
    `);
    await tx.execute(sql`
      INSERT INTO public.applications (id, expert_id, job_id, status, submitted_at)
      VALUES (${application}, ${expert}, ${job}, 'staffed', ${at})
    `);
    await tx.execute(sql`
      INSERT INTO public.application_steps (id, application_id, job_id, job_step_id, status, score)
      VALUES (${applicationStep}, ${application}, ${job}, ${jobStep}, 'passed', 85)
    `);
    await tx.execute(sql`
      INSERT INTO public.assessment_attempts (
        id, expert_id, assessment_id, assessment_version_id, application_step_id, application_id,
        attempt_number, status, submitted_at, graded_at, final_score, passed, responses
      )
      VALUES (
        ${newId()}, ${expert}, ${assessment}, ${assessmentVersion}, ${applicationStep}, ${application},
        1, 'graded', ${at}, ${at}, 85, true, '{"answer":2}'
      )
    `);
    await tx.execute(sql`
      INSERT INTO public.expert_step_results (
        id, expert_id, kind, assessment_id, status, score, source_application_id
      )
      VALUES (${newId()}, ${expert}, 'assessment', ${assessment}, 'passed', 85, ${application})
    `);
    await tx.execute(sql`
      INSERT INTO public.offers (
        id, application_id, project_id, status, rate_minor, currency, rate_unit, message,
        sent_at, responded_at, created_by, updated_at
      )
      VALUES (
        ${offer}, ${application}, ${project}, 'accepted', 8500, 'USD', 'hour',
        'Please join the historical pilot.', ${at}, ${at}, ${ops}, ${at}
      )
    `);
    await tx.execute(sql`
      INSERT INTO public.contract_templates (id, key, name, created_by)
      VALUES (${template}, 'historical_msa', 'Historical agreement', ${ops})
    `);
    await tx.execute(sql`
      INSERT INTO public.contract_template_versions (id, template_id, version, body, published_at, created_by)
      VALUES (${templateVersion}, ${template}, 1, 'Signed: {{signer_name}}', ${at}, ${ops})
    `);
    await tx.execute(sql`
      INSERT INTO public.contracts (
        id, expert_id, template_id, template_version_id, application_id, offer_id, status,
        signed_at, signed_file_id, signer_name, merge_data
      )
      VALUES (
        ${newId()}, ${expert}, ${template}, ${templateVersion}, ${application}, ${offer}, 'signed',
        ${at}, ${signedFile}, 'Historical Expert', '{"signer_name":"Historical Expert"}'
      )
    `);
    await tx.execute(sql`
      INSERT INTO public.identity_verifications (
        id, expert_id, status, provider, provider_reference, completed_at
      )
      VALUES (${newId()}, ${expert}, 'approved', 'fake', 'historical-verification', ${at})
    `);
    await tx.execute(sql`
      INSERT INTO public.project_assignments (
        id, project_id, expert_id, application_id, offer_id, role_title, assigned_by, assigned_at
      )
      VALUES (
        ${newId()}, ${project}, ${expert}, ${application}, ${offer}, 'Pilot reviewer', ${ops}, ${at}
      )
    `);
    await tx.execute(sql`
      INSERT INTO public.events (
        id, actor_user_id, actor_role, type, subject_type, subject_id, expert_id, payload, occurred_at
      )
      VALUES (
        ${event}, ${ops}, 'ops', 'offer.sent', 'offer', ${offer}, ${expert},
        jsonb_build_object('applicationId', ${application}::uuid, 'rateMinor', 8500, 'currency', 'USD'),
        ${at}
      )
    `);
    await tx.execute(sql`
      INSERT INTO public.notifications (id, recipient_user_id, event_id, type, channel, title)
      VALUES (${newId()}, ${expert}, ${event}, 'offer.sent', 'in_app', 'Historical offer')
    `);
    await tx.execute(sql`
      INSERT INTO public.notes (id, expert_id, author_user_id, application_id, project_id, body)
      VALUES (${newId()}, ${expert}, ${ops}, ${application}, ${project}, 'Historical pilot note')
    `);
    await tx.execute(sql`
      INSERT INTO public.integrity_signals (id, expert_id, related_expert_id, kind, evidence)
      VALUES (${newId()}, ${expert}, ${relatedExpert}, 'duplicate_phone', '{"matched":true}')
    `);
  });
}
