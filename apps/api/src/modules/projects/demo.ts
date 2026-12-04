import { projects, users, type Db } from '@aptura/db';
import { asc, eq } from 'drizzle-orm';

/** A made-up client, so "create a project" and "invite people" have something to start from. */
const DEMO_PROJECT = {
  name: 'Medical device safety review',
  clientName: 'Brightwater Medical',
  description:
    'Made-up project for the demo. Review post-market safety reports for a new device and flag the ones that need follow-up.',
  status: 'draft' as const,
  requiredSkills: ['protocol review'],
  requiredDomains: ['healthcare'],
  headcountTarget: 4,
};

/** Name of the project this seed adds, so cleanup tools can skip it. */
export const DEMO_PROJECT_NAME = DEMO_PROJECT.name;

/** Repeat-safe: a second run finds the project by name and writes nothing. */
export async function addDemoProject(db: Db): Promise<void> {
  const [owner] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.role, 'ops'))
    .orderBy(asc(users.email))
    .limit(1);
  if (owner === undefined) return;
  const [existing] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.name, DEMO_PROJECT.name));
  if (existing !== undefined) return;
  await db.insert(projects).values({ ...DEMO_PROJECT, createdBy: owner.id });
}
