import { expect, it } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills';
import { Runtime } from '../src/runtime/runtime.js';
import { createMcpServer } from '../src/mcp/server.js';
import { buildInstructions, guide, readDocForContext } from '../src/docs/manifest.js';

it('serves the docs as the `browser` skill through the MCP Skills extension', async () => {
  const rt = new Runtime();
  const session = createMcpServer(rt, 'skills-test');
  const [c, s] = InMemoryTransport.createLinkedPair();
  await session.server.connect(s);
  const client = new Client({ name: 't', version: '0' }, { capabilities: {} });
  await client.connect(c);
  const skills = new SkillsClient(client);
  expect(skills.supported).toBe(true);

  const { skills: listed } = await skills.list();
  expect(listed.map((k) => k.uri)).toEqual(['skill://browser/SKILL.md']);
  const [skill] = listed;
  expect(skill.frontmatter.name).toBe('browser');
  expect(String(skill.frontmatter.description)).toMatch(/browser_run_code/);

  const ctx = { backend: rt.backend(), capabilities: rt.features() };
  const main = await skills.read(skill);
  expect(main.verified).toBe(true);
  expect(main.text).toContain(guide(ctx));
  expect(main.text).toContain('(references/tabs.md)');

  // Every file the entry lists reads back verified, and references are the browser_docs topics verbatim.
  const files = Array.isArray(skill.resources) ? skill.resources : [];
  expect(files.length).toBeGreaterThan(2);
  for (const f of files) expect((await skills.read(skill, f.uri)).verified).toBe(true);
  const tabs = await skills.read(skill, 'references/tabs.md');
  expect(tabs.text).toBe(readDocForContext('tabs', ctx));
  await session.close();
});

it('keeps the always-on instructions short and points them at the skill', () => {
  for (const backend of ['extension', 'electron', 'none'] as const) {
    const text = buildInstructions({ backend, capabilities: ['chrome-api', 'cdp', 'webmcp'] });
    // Claude Code shows at most 4096 characters of server instructions; leave room for host additions.
    expect(text.length).toBeLessThan(2500);
    expect(text).toContain('skill://browser/SKILL.md');
  }
  // An embedded remote session also carries its limits, still well within the budget.
  const remote = buildInstructions({ backend: 'electron', capabilities: ['chrome-api', 'cdp', 'pending'], caller: 'remote' });
  expect(remote).toContain('Remote session');
  expect(remote.length).toBeLessThan(2500);
  expect(guide({ backend: 'electron', capabilities: ['pending'] })).toContain('## In this browser');
});
