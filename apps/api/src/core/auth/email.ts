import { isReservedAccountEmail } from '@aptura/db';
import { z } from 'zod';

export const emailAddress = z.string().trim().max(254).pipe(z.email());

/** Apply to every proposed account email. Erasure writes its own address. */
export const accountEmail = emailAddress.refine((email) => !isReservedAccountEmail(email));
