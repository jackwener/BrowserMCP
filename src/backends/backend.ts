import type { BrowserEvent, BrowserFeature, Command } from '../protocol.js';
import type { PageOptions, ManagedRuntimePage } from './managed-page.js';

/** Host-owned browser access. No discovery, installation, or process lifecycle. */
export interface BrowserBackend {
  readonly kind: 'electron' | 'extension';
  readonly available: boolean;
  features(): BrowserFeature[];
  createPage(options: PageOptions): Promise<ManagedRuntimePage>;
  subscribe(listener: (event: BrowserEvent) => void): () => void;
  command?(action: Command['action'], params: Partial<Command>): Promise<{ data: unknown }>;
  /** How many tabs some session holds now (claimed or opened by it), across every session and scope. */
  claimedTabs?(): number;
  dispose(): Promise<void>;
}
