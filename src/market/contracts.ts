export type TrackedStatus = 'watching' | 'pending' | 'settled' | 'cancelled';

export const TRACKED_STATUSES: readonly TrackedStatus[] = [
  'watching',
  'pending',
  'settled',
  'cancelled',
];

export function isTrackedStatus(value: string): value is TrackedStatus {
  return (TRACKED_STATUSES as readonly string[]).includes(value);
}
