import { PROJECT_INVITATION_STATUSES } from '@aptura/db';
import { z } from 'zod';
import { pageFields } from '../../core/paging.js';
import { expertProcedure, opsProcedure, router } from '../../trpc.js';
import {
  sendInvitations,
  markInvitationOpened,
  readMyInvitations,
  readProjectInvitations,
  respondToInvitation,
} from './invitations.js';
import { listDormantExperts, reactivateExperts, readReactivationReport } from './reactivation.js';
import {
  createProjectSchema,
  inviteSchema,
  projectIdSchema,
  reactivateSchema,
  reactivationQuerySchema,
  respondSchema,
  setStatusSchema,
  updateProjectSchema,
} from './schemas.js';
import {
  createProject,
  listProjects,
  readProject,
  setProjectStatus,
  updateProject,
} from './service.js';

/** Strand 1: projects, who is invited to them, and bringing past experts back. */
export const projectsRouter = router({
  // Ops
  opsList: opsProcedure.query(({ ctx }) => listProjects(ctx.db)),
  opsGet: opsProcedure
    .input(projectIdSchema)
    .query(({ ctx, input }) => readProject(ctx.db, input.projectId)),
  create: opsProcedure
    .input(createProjectSchema)
    .mutation(({ ctx, input }) => createProject(ctx, ctx.user.id, input)),
  update: opsProcedure
    .input(updateProjectSchema)
    .mutation(({ ctx, input }) => updateProject(ctx, ctx.user.id, input)),
  setStatus: opsProcedure
    .input(setStatusSchema)
    .mutation(({ ctx, input }) => setProjectStatus(ctx, ctx.user.id, input)),

  invite: opsProcedure.input(inviteSchema).mutation(({ ctx, input }) =>
    sendInvitations(ctx, ctx.user.id, {
      ...input,
      kind: 'invite',
    }),
  ),
  invitations: opsProcedure
    .input(
      projectIdSchema.extend({
        ...pageFields(50),
        status: z.enum(PROJECT_INVITATION_STATUSES).optional(),
      }),
    )
    .query(({ ctx, input }) => readProjectInvitations(ctx.db, input)),

  dormant: opsProcedure
    .input(reactivationQuerySchema)
    .query(({ ctx, input }) => listDormantExperts(ctx.db, input)),
  reactivate: opsProcedure
    .input(reactivateSchema)
    .mutation(({ ctx, input }) => reactivateExperts(ctx, ctx.user.id, input)),
  reactivationReport: opsProcedure
    .input(z.strictObject({ projectId: z.uuid().optional() }))
    .query(({ ctx, input }) => readReactivationReport(ctx.db, input.projectId)),

  // Experts: only their own invitations, never anyone else's.
  myInvitations: expertProcedure
    .input(
      z.strictObject({ cursor: pageFields(20).cursor, limit: pageFields(20).limit }).optional(),
    )
    .query(({ ctx, input }) => readMyInvitations(ctx.db, ctx.user.id, input)),
  openInvitation: expertProcedure
    .input(z.strictObject({ invitationId: z.uuid() }))
    .mutation(({ ctx, input }) => markInvitationOpened(ctx, ctx.user.id, input.invitationId)),
  respond: expertProcedure
    .input(respondSchema)
    .mutation(({ ctx, input }) => respondToInvitation(ctx, ctx.user.id, input)),
});
