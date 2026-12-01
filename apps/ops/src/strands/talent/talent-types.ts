import type { createApi } from '../../trpc';

/* The shapes the Talent pages read, taken straight from the API so they cannot drift. */
type Api = ReturnType<typeof createApi>;

export type MatchInput = Parameters<Api['matching']['list']['query']>[0];
export type MatchGroup = MatchInput['group'];
export type MatchPage = Awaited<ReturnType<Api['matching']['list']['query']>>;
export type MatchRow = MatchPage['rows'][number];
export type MatchCheck = MatchRow['checks'][number];
export type StaffingCheck = Awaited<ReturnType<Api['matching']['checkStaffing']['query']>>[number];
export type RulesView = Awaited<ReturnType<Api['matching']['getRules']['query']>>;
export type Requirement = RulesView['items'][number];
export type TermOptions = Awaited<ReturnType<Api['matching']['listTerms']['query']>>;
export type OpsProfile = Awaited<ReturnType<Api['profiles']['getForOps']['query']>>;
