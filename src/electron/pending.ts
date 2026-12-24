import { randomUUID } from 'node:crypto';
import { ActionError } from '../api/errors.js';
import type { PageScope } from './registry.js';

/**
 * Everything the browser is waiting on a decision for: a JavaScript dialog, a file chooser, an
 * extension install, a site permission, an HTTP login, a certificate error, an external app.
 * One queue per browser, pushed by whoever owns the native event (the host for browser UI, the
 * page driver for page-level prompts) and answered by id. Nothing here polls.
 */
export const PENDING_KINDS = ['js_dialog', 'file_chooser', 'extension_install', 'permission', 'http_auth', 'certificate_error', 'external_protocol', 'device_chooser'] as const;
export type PendingKind = typeof PENDING_KINDS[number];

/** A field the answer must or may carry besides `choice`, e.g. files for a file chooser, text for a prompt. */
export interface PendingField { type: 'string' | 'string[]' | 'boolean'; required?: boolean; description?: string }

export interface PendingInput {
  kind: PendingKind;
  /** One line a model reads first, e.g. `Install "Bitwarden" (requests: storage, tabs, <all_urls>)`. */
  title: string;
  /** Structured facts: extension id and permissions, origin, prompt default, file mode... */
  detail?: Record<string, unknown>;
  /** Allowed values for answer.choice, e.g. ['accept', 'cancel']. Empty or absent: no choice, only fields. */
  choices?: string[];
  /** Answer fields besides choice. */
  fields?: Record<string, PendingField>;
  /** Handle of the page that raised it, when one did. */
  page?: string;
}

export interface PendingAnswer { choice?: string; [field: string]: unknown }

/** What a model sees: everything needed to answer without guessing. */
export interface PendingItem {
  id: string;
  kind: PendingKind;
  title: string;
  detail?: Record<string, unknown>;
  choices?: string[];
  fields?: Record<string, PendingField>;
  /** The tab it blocks, as the tab handle and the numeric tabId the session uses. */
  tab?: string;
  tabId?: number;
  openedAt: number;
}

interface Entry { item: Omit<PendingItem, 'tabId'>; scope: PageScope; resolve: (answer: PendingAnswer) => Promise<void> | void; resolving?: Promise<PendingItem> }

const sameScope = (a: PageScope, b: PageScope) => a.workspaceId === b.workspaceId && a.profileId === b.profileId;

function checkInput(input: PendingInput): void {
  if (!input || typeof input !== 'object') throw new ActionError('host_contract_violation', 'Pending item must be an object');
  if (!PENDING_KINDS.includes(input.kind)) throw new ActionError('host_contract_violation', `kind must be one of ${PENDING_KINDS.join(', ')}`);
  if (typeof input.title !== 'string' || !input.title.trim()) throw new ActionError('host_contract_violation', 'title must be a non-empty string');
  if (input.choices !== undefined && (!Array.isArray(input.choices) || input.choices.some(choice => typeof choice !== 'string' || !choice))) throw new ActionError('host_contract_violation', 'choices must be non-empty strings');
  if (input.fields !== undefined) {
    if (!input.fields || typeof input.fields !== 'object') throw new ActionError('host_contract_violation', 'fields must be an object');
    for (const [name, field] of Object.entries(input.fields)) {
      if (name === 'choice' || !['string', 'string[]', 'boolean'].includes(field?.type)) throw new ActionError('host_contract_violation', `field ${name} needs type string, string[] or boolean`);
    }
  }
  if (!input.choices?.length && !Object.keys(input.fields ?? {}).length) throw new ActionError('host_contract_violation', 'A pending item needs choices or fields to answer with');
}

function checkAnswer(item: PendingItem, answer: unknown): PendingAnswer {
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) throw new ActionError('invalid_args', 'answer must be an object such as { choice: "accept" }', undefined, { pending: item });
  const value = answer as PendingAnswer;
  const fields = item.fields ?? {};
  const unknown = Object.keys(value).filter(key => key !== 'choice' && !Object.hasOwn(fields, key));
  if (unknown.length) throw new ActionError('invalid_args', `Unknown answer fields: ${unknown.join(', ')}`, 'Answer with choice and the fields this item lists.', { pending: item });
  if (item.choices?.length) {
    if (!item.choices.includes(value.choice as string)) throw new ActionError('invalid_args', `choice must be one of ${item.choices.map(choice => JSON.stringify(choice)).join(', ')}`, undefined, { pending: item });
  } else if (value.choice !== undefined) throw new ActionError('invalid_args', 'This item takes no choice, only its fields', undefined, { pending: item });
  for (const [name, field] of Object.entries(fields)) {
    const v = value[name];
    if (v === undefined) {
      if (field.required) throw new ActionError('invalid_args', `answer.${name} is required`, field.description, { pending: item });
      continue;
    }
    const ok = field.type === 'string[]' ? Array.isArray(v) && v.every(entry => typeof entry === 'string') : typeof v === field.type;
    if (!ok) throw new ActionError('invalid_args', `answer.${name} must be ${field.type}`, field.description, { pending: item });
  }
  return value;
}

export class PendingQueue {
  private readonly entries = new Map<string, Entry>();
  constructor(private readonly tabIdOf: (page: string) => number | undefined, private readonly onChange?: () => void) {}

  add(scope: PageScope, input: PendingInput, resolve: Entry['resolve']): string {
    checkInput(input);
    if (typeof resolve !== 'function') throw new ActionError('host_contract_violation', 'resolve must be a function');
    const id = randomUUID();
    const item: Omit<PendingItem, 'tabId'> = {
      id, kind: input.kind, title: input.title.trim(), openedAt: Date.now(),
      ...(input.detail && { detail: { ...input.detail } }),
      ...(input.choices?.length && { choices: [...input.choices] }),
      ...(input.fields && Object.keys(input.fields).length && { fields: { ...input.fields } }),
      ...(input.page && { tab: input.page }),
    };
    this.entries.set(id, { item, scope: { ...scope }, resolve });
    this.onChange?.();
    return id;
  }
  /** The event went away by itself (the user answered in the browser UI, the page navigated). Unknown ids are ignored. */
  remove(id: string): boolean {
    const removed = this.entries.delete(id);
    if (removed) this.onChange?.();
    return removed;
  }
  /** Drop every item a page raised, e.g. when it closes or its driver detaches. */
  removePage(page: string): void { for (const [id, entry] of this.entries) if (entry.item.tab === page) this.remove(id); }
  private view(entry: Entry): PendingItem {
    const tabId = entry.item.tab ? this.tabIdOf(entry.item.tab) : undefined;
    return { ...entry.item, ...(tabId !== undefined && { tabId }) };
  }
  /** Items in this scope, oldest first. `visible` limits page-raised items to pages the session may use. */
  list(scope: PageScope, visible: (page: string) => boolean): PendingItem[] {
    return [...this.entries.values()].filter(entry => sameScope(entry.scope, scope) && (!entry.item.tab || visible(entry.item.tab))).map(entry => this.view(entry));
  }
  async resolve(scope: PageScope, visible: (page: string) => boolean, id: string, answer: unknown): Promise<PendingItem> {
    const entry = this.entries.get(id);
    if (!entry || !sameScope(entry.scope, scope) || (entry.item.tab && !visible(entry.item.tab))) {
      throw new ActionError('pending_not_found', `No pending item ${JSON.stringify(id)}`, 'It was answered or went away; call browser.pending.list() for what is still waiting.', { id });
    }
    if (entry.resolving) return entry.resolving;
    const item = this.view(entry);
    const value = checkAnswer(item, answer);
    entry.resolving = (async () => {
      try { await entry.resolve(value); }
      catch (error) {
        entry.resolving = undefined;
        if (error instanceof ActionError) throw error;
        throw new ActionError('pending_resolve_failed', `Answering ${item.kind} failed: ${error instanceof Error ? error.message : String(error)}`, 'Call browser.pending.list(); if the item is still there, try once more or let the user answer it.', { pending: item });
      }
      this.remove(id);
      return item;
    })();
    return entry.resolving;
  }
  clear(): void { this.entries.clear(); }
}
