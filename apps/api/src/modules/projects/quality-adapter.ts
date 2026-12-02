import { readExpertQualityTiers, type Db, type QualityTier } from '@aptura/db';

/**
 * Quality tiers come from the quality module (W4) through the one shared reading,
 * `readExpertQualityTiers`, so Bring back, matching, search and the Quality pages never
 * disagree: an override wins over the rules, and a compliance breach is always
 * `do_not_restaff`. Ops only.
 */
export type QualityTierName = QualityTier;

/** Each expert's tier in force, from their newest reviewed assignment. */
export async function readQualityTiers(
  db: Db,
  expertIds: readonly string[],
): Promise<Map<string, QualityTierName>> {
  if (expertIds.length === 0) return new Map();
  const found = await db.transaction((tx) => readExpertQualityTiers(tx, expertIds));
  return new Map([...found].map(([expertId, { tier }]) => [expertId, tier]));
}
