import { z } from 'zod';
import { REMOVAL_REASONS } from '@aptura/db/enums';
import { consumeRateLimit } from '../../core/rate-limit.js';
import { checkRequestDeadline } from '../../core/http/deadline.js';
import { expertProcedure, opsProcedure, router } from '../../trpc.js';
import { dismissWelcome, readMyDetails, saveDetails, saveWelcomeDetails } from './details.js';
import {
  countryCodeSchema,
  detailsInputSchema,
  legalNameSchema,
  phoneSchema,
  timezoneSchema,
  weeklyHoursSchema,
} from '../../core/expert-details.js';
import {
  availabilityInputSchema,
  confirmAvailability,
  readAvailability,
  saveAvailability,
} from '../../core/expert-availability.js';
import {
  contactPreferencesSchema,
  readContactPreferences,
  saveContactPreferences,
} from '../../core/email/contact-preferences.js';
import { addExpertNote, readExpertRecord, removeExpertFromPool } from './record.js';
import { readMyEarnings } from './earnings.js';
import { readMySetup } from './setup.js';

const ATTACH_LIMIT = { name: 'experts.attach_cv', limit: 60, windowSeconds: 15 * 60 };
const expertInput = z.strictObject({ expertId: z.uuid() });
const privateText = z.string().trim().min(1).max(5_000);

/** The guided setup's details step. The optional LinkedIn link and rate stay as saved. */
const welcomeDetailsSchema = z.strictObject({
  legalName: legalNameSchema,
  phone: z.union([z.null(), phoneSchema]),
  countryCode: countryCodeSchema,
  timezone: timezoneSchema,
  weeklyHoursAvailable: weeklyHoursSchema,
  headline: z
    .string()
    .trim()
    .min(2, 'Add a short headline, such as "Clinical pharmacologist".')
    .max(160, 'Keep your headline to 160 characters.'),
});

export const expertsRouter = router({
  myEarnings: expertProcedure.query(({ ctx }) => readMyEarnings(ctx.db, ctx.user.id)),
  mySetup: expertProcedure.query(({ ctx }) => readMySetup(ctx.db, ctx.user.id)),
  record: opsProcedure
    .input(expertInput)
    .query(({ ctx, input }) => readExpertRecord(ctx.db, ctx.user.id, input.expertId)),

  addNote: opsProcedure
    .input(expertInput.extend({ body: privateText }))
    .mutation(({ ctx, input }) => addExpertNote(ctx, ctx.user.id, input)),

  removeFromPool: opsProcedure
    .input(
      expertInput.extend({
        reason: z.enum(REMOVAL_REASONS),
        note: privateText.optional(),
      }),
    )
    .mutation(({ ctx, input }) => removeExpertFromPool(ctx, ctx.user.id, input)),

  attachCv: expertProcedure
    .input(z.strictObject({ fileId: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      await consumeRateLimit(ctx, ATTACH_LIMIT, [ctx.user.id]);
      checkRequestDeadline(ctx.deadline);
      return ctx.seams.cv.attachCv(ctx.db, { expertId: ctx.user.id, fileId: input.fileId });
    }),

  /** The signed-in expert's saved details and CV state. */
  myDetails: expertProcedure.query(({ ctx }) => readMyDetails(ctx.db, ctx.user.id)),

  /** Replaces the whole details form. Blank optional fields are sent as null. */
  saveMyDetails: expertProcedure
    .input(detailsInputSchema)
    .mutation(({ ctx, input }) => saveDetails(ctx, ctx.user.id, input)),

  /** The `/welcome` details step: the required details and a headline, in one save. */
  saveWelcomeDetails: expertProcedure
    .input(welcomeDetailsSchema)
    .mutation(({ ctx, input }) => saveWelcomeDetails(ctx, ctx.user.id, input)),

  /** Records “I'll finish later” across browsers and future visits. */
  dismissWelcome: expertProcedure.mutation(({ ctx }) => dismissWelcome(ctx, ctx.user.id)),

  /** Hours, time zone, dates and "not available right now". */
  myAvailability: expertProcedure.query(({ ctx }) => readAvailability(ctx.db, ctx.user.id)),

  saveMyAvailability: expertProcedure
    .input(availabilityInputSchema)
    .mutation(({ ctx, input }) => saveAvailability(ctx.db, ctx.user.id, input)),

  /** "Yes, still right" on the 30-day check-in. */
  confirmMyAvailability: expertProcedure.mutation(({ ctx }) =>
    confirmAvailability(ctx.db, ctx.user.id),
  ),

  myContactPreferences: expertProcedure.query(({ ctx }) =>
    readContactPreferences(ctx.db, ctx.user.id),
  ),

  saveMyContactPreferences: expertProcedure
    .input(contactPreferencesSchema)
    .mutation(({ ctx, input }) => saveContactPreferences(ctx.db, ctx.user.id, input)),
});
