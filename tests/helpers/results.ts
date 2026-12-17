/** Read browser_run_code results the way an agent does: markdown sections, plus the host's `_meta` summary. */
type Content = Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
export interface RunCodeResult {
  text: string;
  isError: boolean;
  /** `### Result`, JSON-parsed when it is JSON (strings come back raw). */
  value: unknown;
  error?: { code: string; message: string };
  meta?: { error?: { code: string; message: string }; changes?: Record<string, unknown>; pending?: Array<Record<string, any>>; toolErrors?: unknown[]; fallbacks?: unknown[] };
  sections: Record<string, string>;
  images: Array<{ data: string; mimeType: string }>;
}

export function sections(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const parts = text.split(/^### /m).slice(1);
  for (const part of parts) {
    const nl = part.indexOf('\n');
    out[(nl < 0 ? part : part.slice(0, nl)).trim()] = nl < 0 ? '' : part.slice(nl + 1).replace(/\n+$/, '');
  }
  return out;
}

export function parseRunCode(result: unknown): RunCodeResult {
  const r = result as { content?: Content; isError?: boolean; _meta?: Record<string, unknown> };
  const content = r.content ?? [];
  const text = content.filter(c => c.type === 'text').map(c => c.text ?? '').join('\n');
  const s = sections(text);
  const meta = r._meta?.['browsermcp/result'] as RunCodeResult['meta'];
  let value: unknown;
  if ('Result' in s) { try { value = JSON.parse(s.Result); } catch { value = s.Result; } }
  let error: RunCodeResult['error'];
  if ('Error' in s) {
    const code = /\(code: ([\w-]+)\)/.exec(s.Error)?.[1] ?? 'js_error';
    error = { code, message: s.Error.split(/\n\nHint: |\n\(code: /)[0] };
  }
  return { text, isError: Boolean(r.isError), value, error, meta, sections: s, images: content.filter(c => c.type === 'image').map(c => ({ data: c.data!, mimeType: c.mimeType! })) };
}

/** A minimal MCP client surface (the SDK Client satisfies it). */
export interface ToolCaller { callTool(params: { name: string; arguments?: Record<string, unknown> }, options?: unknown): Promise<unknown> }

export function runCode(client: ToolCaller) {
  return async (code: string, extra: Record<string, unknown> = {}): Promise<RunCodeResult> => parseRunCode(await client.callTool({ name: 'browser_run_code', arguments: { code, ...extra } }));
}
/** Like runCode, but throws on an error result and returns the value. */
export function valueOf(client: ToolCaller) {
  const run = runCode(client);
  return async (code: string, extra: Record<string, unknown> = {}): Promise<any> => {
    const r = await run(code, extra);
    if (r.isError) throw Object.assign(new Error(`${code}\n→ ${r.text}`), { result: r });
    return r.value;
  };
}
export function textOf(result: unknown): string {
  return ((result as { content?: Content }).content ?? []).filter(c => c.type === 'text').map(c => c.text ?? '').join('\n');
}
