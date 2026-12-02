import { projects } from '@aptura/db';
import { desc, inArray } from 'drizzle-orm';
import type { Context } from '../../context.js';

const PAGE = 50;

/** Open projects ops can rank people for, newest first, with only their ID, name and status. */
export async function listProjects({ db }: Pick<Context, 'db'>) {
  const rows = await db
    .select({ id: projects.id, name: projects.name, status: projects.status })
    .from(projects)
    .where(inArray(projects.status, ['draft', 'active']))
    .orderBy(desc(projects.createdAt), desc(projects.id))
    .limit(PAGE + 1);
  return { projects: rows.slice(0, PAGE), more: rows.length > PAGE };
}
