export function nowIso(): string {
  return new Date().toISOString();
}

export function addMinutesIso(iso: string, minutes: number): string {
  const ms = Date.parse(iso);
  const base = Number.isNaN(ms) ? Date.now() : ms;
  return new Date(base + minutes * 60_000).toISOString();
}

export function addHoursIso(iso: string, hours: number): string {
  return addMinutesIso(iso, hours * 60);
}

export function secondsSince(iso: string, now: Date = new Date()): number {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return 0;
  return Math.max(0, Math.floor((now.getTime() - ms) / 1000));
}

export function isExpired(expiresAtIso: string, now: Date = new Date()): boolean {
  const ms = Date.parse(expiresAtIso);
  if (Number.isNaN(ms)) return false;
  return ms <= now.getTime();
}
