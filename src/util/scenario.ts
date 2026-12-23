/**
 * Per-call scenario entered on the dashboard: who we're calling, who the character pretends to
 * be, and why. It travels from /api/call → Plivo answer_url query (`ctx`, signed by Plivo along
 * with the rest of the URL) → the call's Durable Object storage → the call session.
 */

export interface CallScenario {
  /** Name of the person being called ("Gautham"). */
  targetName?: string;
  /** Name the character introduces itself with ("Thangan Chettan"). */
  callerName?: string;
  /** Why the character is calling ("നീ എന്താടാ group call വിളിച്ചപ്പോ എടുക്കാഞ്ഞേ"). */
  reason?: string;
}

const LIMITS = { targetName: 40, callerName: 40, reason: 240 } as const;

/** Trim, drop control characters and cap the length of one field. */
function clean(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined;
  // eslint-disable-next-line no-control-regex
  const s = v.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  return s || undefined;
}

export function sanitizeScenario(input: Record<string, unknown>): CallScenario {
  return {
    targetName: clean(input.targetName, LIMITS.targetName),
    callerName: clean(input.callerName, LIMITS.callerName),
    reason: clean(input.reason, LIMITS.reason),
  };
}

export function isEmptyScenario(s: CallScenario): boolean {
  return !s.targetName && !s.callerName && !s.reason;
}

/** URL-safe base64 of the JSON, so Malayalam text survives the query string intact. */
export function encodeScenario(s: CallScenario): string {
  const bytes = new TextEncoder().encode(JSON.stringify(s));
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodeScenario(param: string | null | undefined): CallScenario {
  if (!param) return {};
  try {
    const b64 = param.replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return sanitizeScenario(JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>);
  } catch {
    return {};
  }
}
