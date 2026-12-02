import { Badge, formatDate, type BadgeTone } from '@aptura/ui';

/** What ranking, Bring back and the expert record know about when an expert can work. */
export type AvailabilitySummary = {
  status: 'available' | 'unavailable' | 'outside_window';
  returnsOn: string | null;
  weeklyHours: number | null;
};

const TONES: Record<AvailabilitySummary['status'], BadgeTone> = {
  available: 'success',
  unavailable: 'danger',
  outside_window: 'warning',
};

export function availabilityText(availability: AvailabilitySummary): string {
  if (availability.status === 'unavailable') {
    return availability.returnsOn === null
      ? 'Not available'
      : `Not available until ${formatDate(availability.returnsOn, { timeZone: 'UTC' })}`;
  }
  if (availability.status === 'outside_window') return 'Outside their dates';
  return availability.weeklyHours === null
    ? 'Available'
    : `Available, ${availability.weeklyHours} h/week`;
}

export function AvailabilityBadge({ availability }: { availability: AvailabilitySummary }) {
  return <Badge tone={TONES[availability.status]}>{availabilityText(availability)}</Badge>;
}
