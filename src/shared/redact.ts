/**
 * Secret values (passwords, one-time codes, card numbers) never reach the model, however agent code read them:
 * `evaluate`, `js`, network bodies, console logs or a site adapter. The host collects the current values of the secret
 * fields in the session's tabs and removes those exact strings from every text it returns. A value the code transformed
 * (encoded, split, hashed) is not recognised; observation and reads already mask the fields themselves.
 */
export const REDACTED = '[redacted secret]';

/** The forms a secret takes in tool output: as is, and JSON-escaped inside a serialized envelope. */
function forms(secret: string): string[] {
  const escaped = JSON.stringify(secret).slice(1, -1);
  return escaped === secret ? [secret] : [secret, escaped];
}

/** One pass over the text: a marker already written is never matched again (a secret "secret" stays one marker). */
export function redactText(text: string, secrets: Iterable<string>): string {
  // Longest first: a secret that contains another is replaced whole.
  const all = [...new Set([...secrets].filter((s) => s.length >= 4).flatMap(forms))].filter((s) => text.includes(s)).sort((a, b) => b.length - a.length);
  if (!all.length) return text;
  return text.replace(new RegExp(all.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g'), () => REDACTED);
}

export function redactContent<T extends { type: string; text?: string }>(content: T[], secrets: Iterable<string>): T[] {
  const list = [...secrets];
  if (!list.length) return content;
  return content.map((c) => (c.type === 'text' && typeof c.text === 'string' ? { ...c, text: redactText(c.text, list) } : c));
}
