import { jobs, projects } from '@aptura/db';
import { sql } from 'drizzle-orm';

/** Load/scale fixtures remain queryable by ID, but stay out of the default demo story. */
export const visibleDefaultProject = sql<boolean>`
  ${projects.name} !~* '^(scale demo:|(?:swarm|swm)(?:[[:space:]]|$))'
  AND coalesce(${projects.description}, '') <> 'Made-up project for the scale seed.'
`;

export const visibleDefaultJob = sql<boolean>`
  ${jobs.title} !~* '^(?:swarm|swm)(?:[[:space:]]|$)'
  AND ${jobs.title} !~* '\\(scale demo\\)$'
  AND coalesce(${jobs.description}, '') <> 'Made-up job for the scale seed. Not open to applicants.'
`;
