import { expect, it } from 'vitest';
import { redactContent, redactText, REDACTED } from '../src/shared/redact.js';

it('removes secrets as written and JSON-escaped, longest first, and keeps short values', () => {
  const secrets = ['hunter2-"x"', 'hunter2', 'abc'];
  const envelope = JSON.stringify({ ok: true, value: { a: 'hunter2-"x"', b: 'pw=hunter2;', c: 'abc' } });
  const out = redactText(envelope, secrets);
  expect(out).not.toContain('hunter2');
  expect(JSON.parse(out).value).toEqual({ a: REDACTED, b: `pw=${REDACTED};`, c: 'abc' });
});

it('leaves images and unchanged content alone', () => {
  const content = [{ type: 'text', text: 'token 123456' }, { type: 'image', data: '123456', mimeType: 'image/png' }];
  expect(redactContent(content, [])).toBe(content);
  expect(redactContent(content, ['123456'])).toEqual([{ type: 'text', text: `token ${REDACTED}` }, content[1]]);
});
