import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { IpcMain, IpcMainEvent, Session } from 'electron';
import { SECRET_FIELD_SELECTOR } from '../shared/redact.js';

export const SECRET_CAPTURE_CHANNEL = 'browsermcp:secret-values';

/**
 * Frame preload for every page of a session, agent-owned or not: when the user submits a form, presses Enter in a
 * secret field, leaves the field or leaves the page, the secret field values of that document go to the main process
 * (never to disk), so a password the user typed and sent (a GET form puts it in the URL) is redacted from what agents
 * read later. It runs in the preload's isolated world and only listens; nothing polls.
 */
export const SECRET_CAPTURE_PRELOAD = `'use strict';
const { ipcRenderer } = require('electron');
const SELECTOR = ${JSON.stringify(SECRET_FIELD_SELECTOR)};
let last = '';
const scan = () => {
  try {
    const out = new Set();
    const visit = (root, depth) => {
      if (depth > 6) return;
      for (const el of root.querySelectorAll(SELECTOR)) { const v = el.value; if (typeof v === 'string' && v.length >= 4) out.add(v); }
      for (const el of root.querySelectorAll('*')) if (el.shadowRoot) visit(el.shadowRoot, depth + 1);
    };
    visit(document, 0);
    const values = [...out].slice(0, 32);
    const key = values.join('\\u0000');
    if (!values.length || key === last) return;
    last = key;
    ipcRenderer.send(${JSON.stringify(SECRET_CAPTURE_CHANNEL)}, values);
  } catch {}
};
const secretTarget = (event) => { const el = event.composedPath ? event.composedPath()[0] : event.target; return Boolean(el && el.matches && el.matches(SELECTOR)); };
addEventListener('submit', scan, true);
addEventListener('change', (event) => { if (secretTarget(event)) scan(); }, true);
addEventListener('keydown', (event) => { if (event.key === 'Enter' && secretTarget(event)) scan(); }, true);
addEventListener('pagehide', scan, true);
addEventListener('beforeunload', scan, true);
`;

/**
 * Install the capture preload on an Electron session and route its reports to `record`. Returns a function that
 * removes both. Pages already loaded get it on their next navigation.
 */
export function captureSecrets(ipcMain: IpcMain, session: Session, dataDir: string, record: (values: string[]) => void): () => void {
  const file = path.join(dataDir, 'secret-capture-preload.js');
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(file, SECRET_CAPTURE_PRELOAD);
  const id = session.registerPreloadScript({ type: 'frame', filePath: file });
  const listener = (event: IpcMainEvent, values: unknown): void => {
    if (event.sender.session !== session || !Array.isArray(values)) return;
    record(values.filter((v): v is string => typeof v === 'string').slice(0, 32));
  };
  ipcMain.on(SECRET_CAPTURE_CHANNEL, listener);
  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    ipcMain.removeListener(SECRET_CAPTURE_CHANNEL, listener);
    try { session.unregisterPreloadScript(id); } catch { /* session gone */ }
  };
}
