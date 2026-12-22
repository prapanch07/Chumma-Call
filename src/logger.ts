/**
 * Minimal structured logger with a pino-like API (`log.info(obj, msg)`, `log.child(bindings)`).
 * Each line is one JSON object on the console, which Cloudflare Workers Logs and `wrangler tail`
 * index as structured fields. Per-call child loggers add `callUuid`, so one call's lines can be
 * filtered out of a busy log.
 */

type Level = 'debug' | 'info' | 'warn' | 'error';
const ORDER: Record<Level | 'silent', number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

/** Read lazily so LOG_LEVEL from Worker vars (set after import) is honoured. */
let minLevel: () => number = () => ORDER.info;
export function setLogLevel(level: string): void {
  const n = ORDER[(level as Level) ?? 'info'] ?? ORDER.info;
  minLevel = () => n;
}

const SECRET_KEYS = /authorization|api[-_]?key|auth[-_]?token|secret|password|xi-api-key/i;

function scrub(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) out[k] = SECRET_KEYS.test(k) ? '[redacted]' : v;
  return out;
}

export class Logger {
  constructor(private readonly bindings: Record<string, unknown> = {}) {}

  child(bindings: Record<string, unknown>): Logger {
    return new Logger({ ...this.bindings, ...bindings });
  }

  private write(level: Level, obj: Record<string, unknown> | string, msg?: string): void {
    if (ORDER[level] < minLevel()) return;
    const fields = typeof obj === 'string' ? {} : obj;
    const line = JSON.stringify({ level, time: new Date().toISOString(), ...this.bindings, ...scrub(fields), msg: typeof obj === 'string' ? obj : msg });
    if (level === 'error') console.error(line);
    else if (level === 'warn') console.warn(line);
    else console.log(line);
  }

  debug(obj: Record<string, unknown> | string, msg?: string): void { this.write('debug', obj, msg); }
  info(obj: Record<string, unknown> | string, msg?: string): void { this.write('info', obj, msg); }
  warn(obj: Record<string, unknown> | string, msg?: string): void { this.write('warn', obj, msg); }
  error(obj: Record<string, unknown> | string, msg?: string): void { this.write('error', obj, msg); }
}

export const logger = new Logger();

/** Mask a phone number for logs: +9198XXXXX210 */
export function maskPhone(n: string | undefined): string {
  if (!n) return '';
  return n.length <= 6 ? '***' : `${n.slice(0, 5)}${'X'.repeat(Math.max(0, n.length - 8))}${n.slice(-3)}`;
}
