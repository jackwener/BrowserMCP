/**
 * Secret values (passwords, one-time codes, card numbers) never reach the model, however agent code read them:
 * `evaluate`, `js`, network bodies, console logs or a site adapter. The host collects the current values of the secret
 * fields in the session's tabs and removes those exact strings from every text it returns. A value the code transformed
 * (encoded, split, hashed) is not recognised; observation and reads already mask the fields themselves.
 */
export const REDACTED = '[redacted secret]';

/**
 * The forms a secret takes in output: as is, URL-encoded (a GET form puts it in the URL query, `+` for spaces) and
 * JSON-escaped inside a serialized envelope.
 */
function forms(secret: string): string[] {
  const url = encodeURIComponent(secret);
  const base = [secret, url, url.replace(/%20/g, '+')];
  return [...new Set(base.flatMap((v) => [v, JSON.stringify(v).slice(1, -1)]))];
}

/**
 * One pass, and markers are left alone: a marker written by an earlier pass (text filtered twice on its way out) is
 * never matched again, so a secret "secret" stays one marker.
 */
export function redactText(text: string, secrets: Iterable<string>): string {
  // Longest first: a secret that contains another is replaced whole.
  const all = [...new Set([...secrets].filter((s) => s.length >= 4).flatMap(forms))].filter((s) => text.includes(s)).sort((a, b) => b.length - a.length);
  if (!all.length) return text;
  const pattern = new RegExp(all.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
  return text.split(REDACTED).map((part) => part.replace(pattern, () => REDACTED)).join(REDACTED);
}

/**
 * Page-side scan of one document (and its open shadow roots) for secret field values, as a self-contained expression:
 * backends that reach every frame directly (a cross-origin iframe included) run it in each frame. Values under 4
 * characters are not collected.
 */
export const SECRET_FIELD_SELECTOR = 'input[type=password],input[autocomplete~=one-time-code],input[autocomplete~=cc-number],input[autocomplete~=cc-csc],input[autocomplete~=current-password],input[autocomplete~=new-password]';
export const SECRET_SCAN_JS = `(() => {
  const out = new Set();
  const visit = (root, depth) => {
    if (depth > 6) return;
    for (const el of root.querySelectorAll(${JSON.stringify(SECRET_FIELD_SELECTOR)})) { const v = el.value; if (typeof v === 'string' && v.length >= 4) out.add(v); }
    for (const el of root.querySelectorAll('*')) if (el.shadowRoot) visit(el.shadowRoot, depth + 1);
  };
  visit(document, 0);
  return [...out].slice(0, 32);
})()`;

export function redactContent<T extends { type: string; text?: string }>(content: T[], secrets: Iterable<string>): T[] {
  const list = [...secrets];
  if (!list.length) return content;
  return content.map((c) => (c.type === 'text' && typeof c.text === 'string' ? { ...c, text: redactText(c.text, list) } : c));
}

/** Redact any JSON-serializable value (a log notification, an event): strings anywhere inside it. */
export function redactValue<T>(value: T, secrets: Iterable<string>): T {
  const list = [...secrets];
  if (!list.length || value === undefined) return value;
  if (typeof value === 'string') return redactText(value, list) as T;
  const json = JSON.stringify(value);
  const out = redactText(json, list);
  return out === json ? value : JSON.parse(out) as T;
}
