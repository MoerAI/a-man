/**
 * Pure formatting helpers for dashboard display.
 * No side-effects, no Date.now() calls — all times are caller-injected.
 */

/** Format a UTC countdown from `now` to `resetAt`. */
export function formatCountdown(resetAt: string | Date | null | undefined, now: number): string {
  if (resetAt == null) return '—';

  const resetMs = typeof resetAt === 'string' ? Date.parse(resetAt) : resetAt.getTime();
  const deltaMs = resetMs - now;

  if (deltaMs <= 0) return '—';
  if (deltaMs < 60_000) return '<1m';

  const totalMinutes = Math.floor(deltaMs / 60_000);
  const totalHours = Math.floor(totalMinutes / 60);
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  const minutes = totalMinutes % 60;

  if (days > 0) return `${days}d ${hours}h`;
  return `${totalHours}h ${minutes}m`;
}

/** Clamp a number to the 0–100 range. */
export function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, value));
}

/** Map a tier to a display badge. */
export function tierBadge(tier: 'official' | 'undocumented' | 'disallowed'): {
  label: string;
  variant: 'official' | 'best-effort' | 'unofficial';
} {
  switch (tier) {
    case 'official':
      return { label: 'Official', variant: 'official' };
    case 'undocumented':
      return { label: 'Best-effort', variant: 'best-effort' };
    case 'disallowed':
      return { label: 'Best-effort (unofficial)', variant: 'unofficial' };
  }
}
