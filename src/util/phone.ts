/** E.164 validation: "+", country code 1–9, 8–15 digits total; Indian mobiles checked more strictly. */
export function validatePhone(raw: unknown, ownNumber?: string): { ok: true; number: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') return { ok: false, error: 'phoneNumber must be a string in E.164 format, e.g. +919876543210' };
  const n = raw.replace(/[\s\-()]/g, '');
  if (!/^\+[1-9]\d{7,14}$/.test(n)) return { ok: false, error: 'phoneNumber must be E.164 format: + then country code and number, e.g. +919876543210' };
  if (n.startsWith('+91') && !/^\+91[6-9]\d{9}$/.test(n)) return { ok: false, error: 'Indian mobile numbers must be +91 followed by 10 digits starting with 6-9' };
  if (ownNumber && n === ownNumber.replace(/[\s\-()]/g, '')) return { ok: false, error: 'Cannot call the Plivo caller-ID number itself' };
  return { ok: true, number: n };
}
