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

it('redacts host-known secrets in every session until removed', async () => {
  const { Runtime } = await import('../src/runtime/runtime.js');
  const rt = new Runtime();
  const remove = rt.addSecrets(['stored-pass', 'abc']);
  const again = rt.addSecrets(['stored-pass']);
  expect([...await rt.sessionSecrets('none')]).toEqual(['stored-pass']);
  rt.session('s1');
  expect([...await rt.sessionSecrets('s1')]).toEqual(['stored-pass']);
  remove();
  expect([...await rt.sessionSecrets('s1')]).toEqual(['stored-pass']);
  again();
  expect([...await rt.sessionSecrets('s1')]).toEqual([]);
});

it('replaces in one pass, so a secret that is part of the marker does not corrupt it', () => {
  expect(redactText('a=secret b=secret', ['secret'])).toBe(`a=${REDACTED} b=${REDACTED}`);
  expect(redactText('x redacted y', ['redacted', 'x red'])).toBe(`${REDACTED}acted y`);
});

it('catches URL-encoded secrets and redacts structured log data', async () => {
  const { redactValue } = await import('../src/shared/redact.js');
  const secret = 'p@ss word&1';
  const event = { kind: 'navigated', url: `https://x.test/login?user=kaze&pw=${encodeURIComponent(secret).replace(/%20/g, '+')}`, note: `raw ${secret}` };
  const out = redactValue(event, [secret]);
  expect(JSON.stringify(out)).not.toContain('p%40ss');
  expect(out).toEqual({ kind: 'navigated', url: `https://x.test/login?user=kaze&pw=${REDACTED}`, note: `raw ${REDACTED}` });
  expect(redactValue(event, [])).toBe(event);
});

it('filters log and browser-event notifications sent to MCP clients', async () => {
  const { Runtime } = await import('../src/runtime/runtime.js');
  const { createMcpServer } = await import('../src/mcp/server.js');
  const { Client, InMemoryTransport } = await import('@modelcontextprotocol/client');
  const rt = new Runtime();
  const session = createMcpServer(rt, 'log-test');
  const [c, s] = InMemoryTransport.createLinkedPair();
  await session.server.connect(s);
  const client = new Client({ name: 't', version: '0' }, { capabilities: {} });
  const seen: unknown[] = [];
  client.setNotificationHandler('notifications/message', (n: { params: { data: unknown } }) => { seen.push(n.params.data); });
  await client.connect(c);
  rt.addSecrets(['Sub-8831-pw']);
  rt.emit('log', 'submitted Sub-8831-pw');
  rt.emit('browser-event', { kind: 'tab_navigated', session: 'mcp:log-test', page: 'p1', url: 'https://x.test/?pw=Sub-8831-pw' } as never);
  await new Promise((r) => setTimeout(r, 50));
  expect(JSON.stringify(seen)).not.toContain('Sub-8831');
  expect(seen).toEqual([`submitted ${REDACTED}`, { kind: 'tab_navigated', session: 'mcp:log-test', page: 'p1', url: `https://x.test/?pw=${REDACTED}` }]);
  await session.close();
});

it('leaves markers from an earlier pass intact when text is filtered twice', () => {
  const once = redactText('pw=secret', ['secret']);
  expect(redactText(once, ['secret'])).toBe(`pw=${REDACTED}`);
  expect(redactText(`${once} and secret`, ['secret', 'redacted'])).toBe(`pw=${REDACTED} and ${REDACTED}`);
});

it('redacts values the browser observed outside any session', async () => {
  const { Runtime } = await import('../src/runtime/runtime.js');
  const rt = new Runtime();
  rt.noteSecrets(['Usr 4471&pw', 'ab']);
  rt.session('s');
  expect([...await rt.sessionSecrets('s')]).toEqual(['Usr 4471&pw']);
  expect([...rt.allSecrets()]).toEqual(['Usr 4471&pw']);
});
