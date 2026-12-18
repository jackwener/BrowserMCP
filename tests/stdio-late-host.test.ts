import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills';
import { Runtime } from '../src/runtime/runtime.js';
import { startIpcServer } from '../src/host/ipc.js';

describe('stdio launcher when Chrome starts later', () => {
  const cleanup: Array<() => Promise<void> | void> = [];
  afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

  it('keeps tool discovery and the same MCP connection alive until the host appears', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'browsermcp-late-host-'));
    cleanup.push(() => fs.rmSync(home, { recursive: true, force: true }));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', path.resolve('src/main.ts'), 'stdio'],
      env: { ...process.env, HOME: home },
      stderr: 'pipe',
    });
    const client = new Client({ name: 'late-host-test', version: '1' }, { capabilities: {} });
    let toolsChanged!: () => void;
    const changed = new Promise<void>((resolve) => { toolsChanged = resolve; });
    client.setNotificationHandler('notifications/tools/list_changed', async () => { toolsChanged(); });
    await client.connect(transport);
    cleanup.push(() => client.close());

    expect(client.getInstructions()).toContain('BrowserMCP');
    expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual(['browser_docs', 'browser_run_code', 'browser_snapshot', 'browser_tabs']);
    // The `browser` skill is served before the host is up, from the launcher's own copy of the docs.
    const skills = new SkillsClient(client);
    const [offlineSkill] = (await skills.list()).skills;
    expect(offlineSkill.uri).toBe('skill://browser/SKILL.md');
    expect((await skills.read(offlineSkill)).verified).toBe(true);
    const offline = await client.callTool({ name: 'browser_run_code', arguments: { code: 'await page.goto("https://example.com")' } });
    expect(offline.isError).toBe(true);
    expect(offline.content).toMatchObject([{ type: 'text', text: expect.stringContaining('host_unavailable') }]);

    const rt = new Runtime();
    const host = await startIpcServer(rt, { version: 'test', probe: async () => ({ browserId: 'late-browser', extensionResponsive: true }) });
    let activeHost = host;
    cleanup.push(async () => { await activeHost.close(); await rt.shutdown(); });
    const run = path.join(home, '.browsermcp', 'run');
    fs.mkdirSync(run, { recursive: true });
    const publish = (instance: typeof host, browserId = 'late-browser') => {
      const file = path.join(run, `${instance.instanceId}.json`);
      fs.writeFileSync(file, JSON.stringify({ pid: process.pid, browserId, instanceId: instance.instanceId, endpoint: instance.endpoint, version: 'test' }));
      return file;
    };
    const other = await startIpcServer(rt, { version: 'other', probe: async () => ({ browserId: 'other-browser', extensionResponsive: true }) });
    cleanup.push(() => other.close());
    const firstFile = publish(host);
    const otherFile = publish(other, 'other-browser');
    const ambiguous = await client.callTool({ name: 'browser_docs', arguments: { topic: 'status' } });
    expect(ambiguous.content).toMatchObject([{ type: 'text', text: expect.stringContaining('browser_selection_required') }]);
    await expect.poll(() => rt.sessions.size).toBe(0);
    const diagnostic = await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
      "import { doctor } from './src/host/doctor.ts'; console.log(JSON.stringify(await doctor()))"], { env: { ...process.env, HOME: home } });
    const report = JSON.parse(diagnostic.stdout);
    expect(report.host.running).toBe(true);
    expect(report.advice.join(' ')).toContain('Set browserId');
    expect(report.advice.join(' ')).not.toContain('Host not reachable');
    fs.rmSync(otherFile);

    // A crashed host leaves a record and endpoint; discovery reclaims both.
    const dead = spawnSync(process.execPath, ['-e', '']);
    const staleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browsermcp-ipc-'));
    cleanup.push(() => fs.rmSync(staleDir, { recursive: true, force: true }));
    const staleEndpoint = path.join(staleDir, 'host.sock');
    fs.writeFileSync(staleEndpoint, '');
    const staleFile = path.join(run, '00000000-0000-0000-0000-000000000000.json');
    fs.writeFileSync(staleFile, JSON.stringify({ pid: dead.pid, browserId: 'dead', instanceId: path.basename(staleFile, '.json'), endpoint: staleEndpoint }));

    let timeout!: NodeJS.Timeout;
    try {
      await Promise.race([changed, new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('tools/list_changed was not sent')), 5000); })]);
    } finally { clearTimeout(timeout); }
    const online = await client.callTool({ name: 'browser_docs', arguments: { topic: 'status' } });
    expect(online.isError).not.toBe(true);
    // Once the host is up the skill comes from it, files verified against the host's entry.
    const [onlineSkill] = (await skills.list()).skills;
    expect((await skills.read(onlineSkill, 'references/tabs.md')).verified).toBe(true);
    expect(fs.existsSync(staleFile)).toBe(false);
    expect(fs.existsSync(staleDir)).toBe(false);
    expect(rt.sessions.size).toBe(1);
    expect(online.content).toMatchObject([{ type: 'text', text: expect.stringContaining('"ok":true') }]);
    expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual(['browser_docs', 'browser_run_code', 'browser_snapshot', 'browser_tabs']);
    await client.callTool({ name: 'browser_run_code', arguments: { code: 'let oldBinding = 42' } });
    // A business error containing "closed" must not tear down a healthy session.
    await expect(client.readResource({ uri: 'browsermcp://closed' })).rejects.toThrow();
    const retained = await client.callTool({ name: 'browser_run_code', arguments: { code: 'oldBinding' } });
    expect(retained.content).toMatchObject([{ type: 'text', text: expect.stringContaining('### Result\n42') }]);
    await host.close();
    fs.rmSync(firstFile);
    publish(other, 'other-browser');
    const wrongProfile = await client.callTool({ name: 'browser_docs', arguments: { topic: 'status' } });
    expect(wrongProfile.content).toMatchObject([{ type: 'text', text: expect.stringContaining('host_unavailable') }]);
    activeHost = await startIpcServer(rt, { version: 'restarted', probe: async () => ({ browserId: 'late-browser', extensionResponsive: true }) });
    publish(activeHost);
    // Discovery may reconnect but must not consume the session-loss notice.
    await client.listTools();
    const restarted = await client.callTool({ name: 'browser_run_code', arguments: { code: 'let replayed = true' } });
    expect(restarted.content).toMatchObject([{ type: 'text', text: expect.stringContaining('session_restarted') }]);
    const fresh = await client.callTool({ name: 'browser_run_code', arguments: { code: '[typeof oldBinding, typeof replayed]' } });
    expect(fresh.content).toMatchObject([{ type: 'text', text: expect.stringContaining('["undefined","undefined"]') }]);
    const interrupted = client.callTool({ name: 'browser_run_code', arguments: { code: 'await new Promise(() => {})' } });
    await expect.poll(() => [...rt.sessions.values()].some(s => s.js?.status().state === 'running')).toBe(true);
    await activeHost.close();
    expect((await interrupted).content).toMatchObject([{ type: 'text', text: expect.stringContaining('command_outcome_unknown') }]);

  });
});
