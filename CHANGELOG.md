# Changelog

## Unreleased

- fix: when an MCP session closes unexpectedly (`closing: true`), agent-opened tabs that are active, visible (e.g. in split view or another window), or pinned are handed back to the user (`release`, `origin: 'user'`) instead of being silently closed; explicit `finish()` is unchanged
- fix: discover and click extension overlays inside closed shadow roots and out-of-process iframes (such as 1Password passkey popups): closed-shadow discovery now includes unregistered custom elements, `0x0`/popover hosts, and prioritized parallel batch draining; snapshots capture overlays mounted directly under `<html>` outside `<body>`; frame probing and enumeration pierce shadow roots and return per-document routes; input events in OOPIFs dispatch to the OOPIF's own CDP session with local coordinates (working in both foreground and background tabs); top-level coordinate clicks route into iframes/OOPIFs at that point; clicks that immediately destroy their child frame report `changed` instead of `not_delivered`/`unknown`; guide notes interacting with in-page password manager / passkey prompts directly
- feat: `visible` in `user.tabs()` and in `user.close` conditions: the tab is on screen in some window or split view. `active` names one tab only, so closing with `active: false` could take a tab the user was looking at in another window; the cleanup example uses `visible: false`
- feat: `user.tabs()` reports `origin`: `agent` for a tab an agent session opened, ended, and could not close; `user` for everything else, tabs handed back included (Kaze GitHub #192). The Chrome extension also reports `pinned` now
- feat: `user.close([{ tabId, expect: { url, active, pinned, origin } }])` closes a tab only if the conditions still hold right before it closes; `failed` entries carry `code` and `mismatch`. Plain ids work as before. An extension too old to check conditions refuses the call instead of closing
- fix: a session that ends lets go of a tab it could not close. It stayed claimed by the dead session, so nobody could see, claim or close it
- fix: each of several parallel calls reports its own page. Before a session's first `browser_run_code`, parallel `browser_tabs` calls did not take turns, so two `select`s both answered with the last one's page; reads did not hold later calls back; and `browser_run_code` read its page section after its turn. All calls about the session's pages now take turns from the first one, and what a call reports is read inside its turn
- fix: tool arguments are read as models send them. Every tool's input first drops optional fields sent as `null` (or `""` for a non-string), reads numbers and booleans sent as text (`"0"`, `"false"`), arrays and objects sent as JSON text, and enum values in another case or with spaces; only then is it validated. Some models (DeepSeek among them) send `null` for every optional field, so `browser_tabs {action:"list", index:null, …}` failed validation. The schema clients see is unchanged
- fix: tool calls made in parallel take turns instead of failing with `js_busy`: `browser_tabs` and `browser_snapshot` sent while `browser_run_code` runs wait for it, in the order they came, and see what it did. The wait is bounded below the time clients give a call (60 s by default in the MCP SDK): a tab list or snapshot waits at most 10 s, then answers anyway with a note that code is still running; other `browser_tabs` actions wait at most 30 s, then fail with `js_busy` and how to stop the code. Code sent while work from a stopped cell is still completing waits for it (up to 15 s) before `js_busy`, whose hint now names `browser_docs {topic:"status"}` (was a `doctor` tool that no longer exists)
- fix: error hints use the current API. A native dialog's hint said "dialog get … then retry", and retrying the click that opened a confirm submits twice: it now says how to answer it (`pending.resolve`, or `page.on("dialog")` before the action) and not to repeat the action. Hints that named `tab.observe()`, `tab.read`, `tabs_list`, `browser.tabs.list()` or a `doctor` tool now name `browser_snapshot`, `page.ariaSnapshot()`, `browser_tabs` and `browser_docs {topic:"status"}`; a test keeps retired names out of error text
- feat: a snapshot ref survives a re-render. When a framework replaces the element behind a ref (React/Vue: same role and name, new node), the ref finds it again by role and accessible name, as a role locator would, if exactly one element in the document matches; with none or several it is still `stale_ref`. Never across a navigation. SPAs turned refs stale right after a snapshot
- feat: the same `browser_run_code` error twice in a row says so: running it again will fail the same way; look at the page (browser_snapshot) and change the approach. Models, weaker ones especially, resend a failing call unchanged
- feat: a promise from the API used as its value names the missing `await`: `page.requests().map(...)` fails with `missing_await` and the hint `(await page.requests(...)).map`, for every async method of page, frame, locator, context, `user` and `session` (was a bare "is not a function"). In the eval models wrote `page.requests().map` without `await` in most runs that read traffic
- docs: many rows (long lists, feeds, search results) → check `page.requests()` first and page through the page's JSON API with `page.request` instead of scrolling; in the instructions and with an example in the guide. On a 600-row infinite list the eval went from 0/4 to 7/8 correct; scrolling stopped early and reported a partial list as complete
- feat: `browser_docs {topic:"status"}` counts every client's sessions: `busySessions` (a call of a browser tool running, or JavaScript running or draining) next to `sessions` (every connection, idle or not), and `claimedTabs` (tabs some session holds; a count, never which or whose), so a client can tell idle MCP clients from one at work (Kaze GitHub #182/#185)
- feat: `browser_docs` calls are not work: they never make a session busy. `usesBrowser(tool)` / `DOCS_ONLY_TOOLS` say so for hosts that show when an agent controls the browser
- feat: user tabs carry an optional `pinned`; `browser_tabs` marks them `[pinned]`

## 0.1.2 — 2026-12-18

- feat: the agent guide is an Agent Skill, `browser`, served through the MCP Skills extension (SEP-2640, `io.modelcontextprotocol/skills`): `skill://browser/SKILL.md` with the topics under `references/`. Clients with skill support (Claude Code, Claude, VS Code) list it and load it when the model needs it; the stdio launcher serves it even before Chrome connects. `browser_docs` returns the same files to other clients
- change: server instructions are only what every call needs (the tools, the rules, a pointer to the skill), about 1.2 KB instead of 4.9 KB; Claude Code cut the old ones at 4096 characters, dropping the end of the safety rules. The new guide (`docs/guide.md`) says only what differs from Playwright and teaches by examples; `safety.md` is merged into the instructions
- breaking: the `browsermcp://docs/{name}` resources and the `browse` prompt are removed; the skill replaces them
- feat: a cell may end in `return value` (or return early), as models write it: V8 rejects a top-level return while parsing, before anything runs, so such a cell runs again as an async function body; its own variables do not persist. In the eval this was the most common first-call error once the instructions stopped warning against it
- feat: `browser_docs` answers `topic: "browser"` (the skill's name) with the guide
- feat: `page.$eval` / `page.$$eval` (and on frames) work, as `locator(selector).first().evaluate` / `locator(selector).evaluateAll`
- deps: MCP TypeScript SDK 2.6

## 0.1.1 — 2026-12-18

- fix: `browser_docs` without a topic returns the quickstart (the same text as the server instructions, for clients that do not show those to the model) before the topic list; it looked up a doc that did not exist and returned only the topics

## 0.1.0 — 2026-12-18

- breaking: the agent API is Playwright's. Four MCP tools replace all others: `browser_run_code` (JavaScript with `page`, `context` and `expect` as in Playwright, plus `user`, `session`, `pending`, `chrome`, `webmcp`), `browser_snapshot`, `browser_tabs` (list, new, select/borrow, close, release, finish) and `browser_docs`. Playwright members this runtime lacks fail with `not_supported` and name the alternative; misspelt members suggest the closest one. `browser`, `helper`, `agent`, `nodeRepl` and the `js`, `js_reset`, `tab_*`, `tabs_*`, `claim_tab`, `open_tab`, `navigate_tab`, `close_tab`, `release_tab`, `session_finish`, `docs_get`, `doctor` tools are gone
- breaking: snapshots are Playwright AI snapshots with short refs (`[ref=e12]`, `page.getByRef('e12')`), child frames inline; refs never repeat within a tab, so a ref from an earlier page is reported stale instead of hitting another element
- breaking: tool results are text sections (`### Result`, `### Error … (code: X)`, `### Page`, `### Changes`, `### Waiting for a decision`); data for the embedding app (error code, changes, pending, toolErrors, fallbacks) is in `_meta['browsermcp/result']`
- breaking: site adapters, `sites`/`tools`/`recon`, adapter tools and the adapter SDK are removed; site knowledge belongs to the embedding app (e.g. a site.md)
- feat: the API reference is generated from Playwright's own type declarations and the implementation (`browser_docs {topic:"api", member:"Locator.click"}`)
- feat: strict mode violations list every match with its ref; locators print and are named in errors as Playwright writes them
- perf: a locator that matches nothing on a page that has stopped changing fails in about 2 s unless a timeout was given; back-to-back reads share one secret-field scan
- feat: the js bridge's guest half (`js-guest.mjs`) runs in any JavaScript realm and runs adapter modules with a context bound to the call (`JsSession.invoke`); where cells run is pluggable (`createMcpServer(rt, id, { caller: 'remote', guest })`): a remote session's cells and adapters run in its guest, never in this process, and it cannot write adapters
- refactor(adapters): built-in adapters use web APIs only (bilibili WBI md5 and b23.tv short links, X search cursors), enforced by a test, so they run in a sandbox without Node
- feat: `Runtime.noteSecrets(values)` records secret values the browser observed outside any session (a form the user submitted); they are redacted everywhere for the life of the process
- fix: redacting already-redacted text leaves its markers intact (output filtered twice on the way out)
- feat: backends with the `secrets` feature scan every frame of a page for secret field values, cross-origin iframes included; others keep the top-document scan
- feat: `Runtime.addSecrets(values)` lets a host redact secrets it already knows (stored credentials) from every tool result, including values in frames the page scan cannot read
- fix: release notes come from the leading Unreleased section, which the release consumes
- fix: a secret read in a js call stays redacted when the same call submits, navigates or closes its page: every Tab operation records the page's secret field values before it runs
- fix: redaction replaces all secrets in one pass, so a secret that appears inside the marker no longer corrupts it
- feat: `Runtime.allSecrets()` returns every secret seen or registered, for host outputs that do not pass through a tool result
- fix: log notifications (`notifications/message`: runtime logs and browser events with their URLs) pass the same secret filter as tool results; URL-encoded secrets (a GET login form's query) are recognised

## 0.0.44 — 2026-12-01

- fix: a label locator no longer fills a field the page mislabels: a field with several differently worded labels, or a password label on a non-password field next to a password field, fails with `selector_ambiguous` listing the form's fields; label targets prefer the exact whole label; fill/type outcomes report the `field` typed into
- feat: secret field values (passwords, one-time codes, card numbers) are redacted from every tool result, whatever code read them
- feat: Playwright-style calls in js (`tab.click`, `tab.locator(...).click()`, `page.goto`, `waitForSelector` …) fail with a hint naming the Tab call that does the job

## 0.0.43 — 2026-11-13

- feat: report tool errors and fallbacks with each js call
- chore: add AX feedback issue form

## 0.0.42 — 2026-11-12

- chore(extension): 0.0.30
- feat: report each js call's side effects, page issues and site commands
- feat: point js syntax errors at the cell's line

## 0.0.41 — 2026-11-12

Unify single-target name disambiguation across actions, DOM clicks, upload, targeted observation, reading, and expectations. Improve child-frame recovery hints, including frames inside shadow roots. Includes Chrome extension 0.0.29.

## 0.0.40 — 2026-11-11

Unified stable and embedded 0.0.40 release line. Adds content readiness waiting, closed Shadow DOM support, actionable ambiguity candidates, improved action feedback, compact observations, hidden-content filtering, and Chrome extension 0.0.28.

## 0.0.39 — 2026-11-11

Improve browser Agent Experience: wait for page content after navigation, observe and act inside closed shadow roots, report action outcomes, return named ambiguity candidates, keep waiting for late targets, compact layout tables, hide closed details and transparent text, and expose empty fields and selection state. Includes Chrome extension 0.0.28 and updated release-gate coverage.

## 0.0.38 — 2026-11-09

Index built-in adapters from a build-generated manifest without importing command modules at startup or during search. Load a command module on execution. Validate manifest metadata and preserve live indexing for writable user adapters. Build, targeted checks, real Electron and installed ASAR verification completed before release.

## 0.0.37 — 2026-10-28

Improve Agent Experience across browser backends: compact viewport observations with explicit scope and semantic pagination; navigation readiness conditions shared with expect; explicit evaluation timeout outcomes and bounded error details; API signatures in unknown-method recovery; clear reading continuation and close receipts.

## 0.0.36 — 2026-10-28

Make existing site adapters discoverable at agent initialization: show loaded sites and command counts, document direct sites_search to site_run invocation without enabling, and clarify application-owned adapter storage.

## 0.0.35 — 2026-10-28

Add shared typed browser commands and session helpers, including navigate_tab and close_tab. Reuse existing tabs and preserve handoff handles. Protocol revision 5 requires extension 0.0.27 and a matching host.

## 0.0.34 — 2026-10-22

Enforce strict evaluate options and lossless REPL call transport. Separate user data from internal RPC references. Return explicit tab discovery scope, counts and pagination using shared backend contracts. Reject malformed backend responses. Protocol revision 4 requires updating host and extension together; read openTabs results from items.

## 0.0.33 — 2026-10-20

- refactor: standardize BrowserMCP runtime names and simplify configuration
- feat: simplify browser targets, verification and continuations for agents

## Unreleased

- Reuse observed refs directly across frames for observe, find, read, act, and expect; keep document identity without a second ref system.
- Verify scoped targets with value, checked, selected, enabled, visibility, and text conditions, returning actual evidence on failure.
- Return copyable continuation arguments; accept popup entries and download results directly in follow-up calls.
- Announce changed page-tool catalogs during observation, with bounded summaries and on-demand schemas.
- Simplify runtime instructions and correct explicit nth behavior. Extension 0.0.25 adds scoped verification and Main World frame routing; reload the extension after upgrading.

- Standardize runtime paths, IPC, MCP resource URIs, extension storage and messages, and injected globals on BrowserMCP naming. The Native Messaging host is `com.browsermcp.host`.
- Remove product-specific environment overrides. Browser selection uses `config.json`; MCP clients use the launcher generated by setup.
- Move configuration, adapters, host state, and the launcher to `~/.browsermcp`. Reinstall the updated extension and run `browsermcp setup` again. Old directories, environment variables, client registrations, and SDK import aliases are not migrated or supported.

## 0.0.32 — 2026-10-20

- Rename the project to BrowserMCP, the npm package to `@jackwener/browsermcp`, and the CLI to `browsermcp`; rename the Chrome extension to BrowserMCP Connector (0.0.24).
- Migrate selected MCP client registrations while retaining the extension ID, native host identity, local data, and legacy adapter SDK imports.
- Move the repository to jackwener/browsermcp and update setup, documentation, and release artifacts.

Upgrade: npm install -g @jackwener/browsermcp, then browsermcp setup. Reload the extension and reconnect your MCP client.

## 0.0.31 — 2026-10-20

- Probe browser health before creating MCP sessions. Automatically choose a responsive host when multiple instances share one browserId; preserve already connected sessions.
- Diagnose each host independently and retire hosts whose extension stops responding. Bound shutdown and handle native pipe errors.
- Move extension ping outside page/session initialization. Ship extension 0.0.23.

Upgrade note: reload the extension after upgrading npm to restart the native host with the new IPC handshake, then restart the MCP client.

- Page observations across the main document and child frames under one output budget, with explicit cursors over an immutable capture. Remove recursive branch folding that could hide the same branch on every expansion.
- Scope observations directly with existing locators or refs, and remove inert ARIA wrappers while preserving names, states, refs and explanatory text.
- Describe observation continuation in the MCP tool itself; distinguish output pagination, frame capture coverage, long-text fragments and abbreviated metadata.

## 0.0.30 — 2026-10-14

- Replace the local HTTP bridge with MCP over Unix domain sockets / Windows named pipes; remove port, token, and remote MCP configuration.
- Reuse initialized host connections, keep each client session isolated, and reconnect to the same browser profile. Report session loss explicitly and never replay interrupted operations.
- Distinguish browser selection from connection failures and reclaim stale IPC endpoints after host crashes.
- Preserve explicitly organized tab groups through session cleanup.
- Remove unused dependencies and frame-session code; consolidate extension packaging.

Upgrade note: this release requires extension 0.0.22 alongside npm package 0.0.30. Update both, then reload the extension and restart your MCP client to switch from the old HTTP launcher to local IPC. Existing MCP stdio command configuration stays the same. Windows named pipes have not been verified on a Windows machine.

## 0.0.29 — 2026-10-09

- chore: prepare extension 0.0.21 release
- test: trim suite to core integration coverage
- fix: preserve input semantics and verify settled control values

## 0.0.28 — 2026-10-08

- fix: keep action targets out of page DOM and disable cursor by default

## 0.0.27 — 2026-09-30

- feat: add Gmail API write adapters

## 0.0.26 — 2026-09-30

- Unify element refs across ARIA, DOM, find and actions, with document/frame-scoped identity and actionable stale-ref errors.
- Resolve ARIA refs through the producing engine; prevent unregistered refs and large-capture eviction, and correctly handle quoted snapshot names.
- Clarify persistent REPL output directly in MCP guidance and diagnostics; preserve standard JavaScript semantics and bindings.
- Keep native host and MCP launchers working across Node upgrades, with installation and startup diagnostics.
- Read X search from observed UI evidence and improve Windows browser-connection recovery guidance.
- Ship Chrome extension 0.0.19; update the extension to receive the browser-side ref fixes.

## 0.0.25 — 2026-09-28

- Fix JavaScript execution on Node 26 while retaining Node 22+ support, using one V8 Inspector REPL implementation across Node 22, 24 and 26.
- Preserve bindings after ordinary errors, correctly report falsy exceptions, and support redeclaring top-level bindings across calls.
- Drain dispatched API work within the call timeout; handle unobserved RPC failures and prevent late callbacks from affecting later calls.
- Validate persistent JavaScript execution through the native host and MCP, with Node 22/24/26 release checks.
- Chrome extension remains at 0.0.18; this release changes the local host only.

## 0.0.24 — 2026-09-28

- Expose native Chrome APIs with on-demand signatures, direct CDP commands, and bounded event streams in the REPL.
- Support writable Main World evaluation with frame targeting and explicit uncertain outcomes without replaying dispatched commands.
- Add page console and extension log capture, and improve native tab/window ownership and session cleanup.
- Add frame-aware ARIA/DOM observations and exact DOM reads across nested and cross-origin frames.
- Ship Chrome extension 0.0.18 with updated runtime documentation and Chrome API reference attribution.

## 0.0.23 — 2026-09-28

- Make js the primary browser workspace with seven default MCP tools; browser actions and adapter authoring use the shared object API.
- Use a persistent Node REPL for variables, functions, classes and top-level await, with interruptible worker execution and explicit timeout/reset/cancellation outcomes.
- Return compact browser handles, bounded output and MCP images, and expose focused API documentation directly through docs_get.
- Keep the adapter draft → trial → activation lifecycle and preserve action validation at the object API boundary.
- Fix live Chrome tab identity and adapter capture during initial navigation; report host/extension protocol drift as a warning.
- Bundle Chrome extension 0.0.17.

Migration: typed browser and adapter-authoring tools have been removed. Use js with browser, tab, tools and recon; use docs_get without arguments for the quickstart. Await every API call. Reset or timeout clears JavaScript bindings but does not undo already dispatched browser operations.

## 0.0.22 — 2026-09-25

- feat: include LinkedIn connection count in profile analytics
- feat: complete API-backed social adapters
- feat: add more LinkedIn API adapters and recover stale adapter tabs
- feat: expand API-backed Facebook and LinkedIn adapters
- feat: add API-backed Gmail Facebook LinkedIn and Discord adapters
- test: keep only critical regression checks

## 0.0.21 — 2026-09-25

- test: use current protocol in setup smoke
- test: trim redundant regression coverage
- chore: bump Chrome extension to 0.0.16
- Improve browser action continuation and protocol clarity
- Improve popup and download action evidence
- Improve agent tab claiming and batch cleanup

## 0.0.20 — 2026-09-25

- release: add manual extension asset and bump extension to 0.0.15
- fix: reuse initial tabs in new browser windows

## 0.0.19 — 2026-09-24

- chore: bump Chrome extension to 0.0.14
- feat: improve MCP browser evidence and agent-facing contracts
- test: focus suite on core agent and browser flows
- ci: automate npm and GitHub releases
- feat: make adapter authoring evidence-driven and runtime-aware

## 0.0.18 — 2026-09-24

- Make site capabilities browsable without a search term and return actionable metadata after defining an adapter. Validate replacements before installing them, refresh discovery and typed tool schemas when definitions change, and reject unknown or malformed command arguments.
- Load the JavaScript API reference on demand instead of attaching it to the first `js` result. Keep the result envelope first, isolate concurrent call output, and update MCP guidance and connection documentation.
- Serialize adapter workflows sharing a site tab. Stop replaying tool calls after a host disconnect; report uncertain outcomes from interrupted or timed-out operations so agents can inspect state before retrying.

## 0.0.17 — 2026-09-24

- Export the adapter SDK directly from the main package as `opencli-mcp/adapter-sdk`. Built-in and user-defined adapters now use the same package path without a separate bundled SDK dependency.

## 0.0.16 — 2026-09-24

- Keep the stdio MCP connection available when Chrome is not running yet. Core tools, docs, and prompts remain discoverable; tool calls report `host_unavailable` until the Chrome host connects. Notify MCP clients when the host appears or changes so they can refresh site tools.
- Include the Apache-2.0 license in the bundled adapter SDK and align its package metadata with the main package.

## 0.0.15 — 2026-09-24

- Add OpenCode to the client choices in `setup`, preserving existing JSONC config and MCP entries.
- Add Pi to the client choices in `setup` through `pi-mcp-adapter`, preserving other Pi MCP servers.

## 0.0.14 — 2026-09-24

- Let DeepSeek Harness install `opencli-mcp` directly as a bundle. Bundle the local adapter SDK in the npm tarball so pnpm can install the main package without resolving a source-tree `file:` dependency.
- Retire the separate `dsh-plugin-opencli-mcp` package and document one-package setup.

## 0.0.13 — 2026-09-24

- Center the product on one Chrome-backed browser service: remove the embedded stdio runtime, standalone `serve` path, and browser-free adapter mode. The launcher requires a connected Chrome host, and adapters use that same browser connection.
- Remove trace-based tool compilation and its stored evidence. Adapters are explicit functions that must be verified before use; keep network inspection and endpoint discovery as browser capabilities. Update MCP guidance and remove the obsolete embedded smoke test.
- Remove unused favicon-badge hooks, protocol-version and context IDs, ignored adapter options, dead CLI flags, and misleading resource-change notifications for tab events. Restore idle cleanup timers after a service-worker restart, and require bearer tokens in headers rather than URL query strings.
- Redesign the virtual cursor with a compact rounded pointer, blue glow, curved long moves, and reduced-motion support. Interrupted moves now report that they did not arrive.
- Give each MCP client its own browser and JavaScript session. Local stdio launchers create a session ID automatically and clean up on disconnect; direct HTTP clients provide `X-OpenCLI-Session-ID`.
- Clean up tabs when opening fails, and keep tab leases if releasing cannot finish. Closing a tab already removed by Chrome is treated as complete.
- Persist command journal snapshots before executing and before replying, so a retried write cannot silently run twice after a service-worker restart when session storage is available.
- Make browser tab ownership explicit: operations no longer create a tab or adopt an unknown page implicitly. Add searchable `tab_list` discovery with bounded user-tab results and expose tab origin/state.
- Separate `tab_release` / `tab.release()` (leave open) from `tab_close` / `tab.close()` (close), for both agent-created and claimed tabs. Session cleanup reports failed tab closures and leaves their leases available for retry.
- Serialize extension lease persistence to prevent out-of-order state writes. Allow long document reads to continue with `nextStart` and `start`.

## 0.0.12 — 2026-09-23

- Add `tab_read` / `tab.read()` for bounded document text, including lazy content, deduplication, and scroll restoration.
- Collapse large accessibility snapshots into an action map and allow expanding a branch by ref.
- Detect clicks that never reach the page and support explicit `method:"dom"` for single-click activation; real mouse input remains the default.

- Remove the unused OpenCLI CLI dependency tree, legacy page wrappers and CLI argument filtering; use the adapter SDK argument type throughout. Keep only runtime docs in the npm package, clean build output before compilation, and remove historical release artifacts, obsolete design drafts and scripts. Remove unused extension transport operations and error-code compatibility mapping; adapters emit native error codes.

- Remove origin and write-approval policies. Site commands and WebMCP calls execute directly without confirmation prompts; remove policy configuration, `session.allowOrigin`, and confirmation arguments.

## 0.0.11 — 2026-09-23

- Reject ambiguous browser actions and missing action values before execution. Return full snapshots by default, with diff available explicitly.
- Include complete argument metadata in site search and validate site arguments before write approval.
- Update adapter-definition guidance and Chrome Web Store installation documentation.

- Let users select which MCP clients `setup` configures. Interactive setup defaults to manual configuration; scripts use `--clients claude,codex`, `manual`, or `none`. Unselected clients are left untouched and cancelling the prompt makes no changes.

- Make `setup` the single connection-configuration command: register the browser host and selected MCP client CLIs, guide Chrome Web Store installation only when disconnected, and verify the live connection. Existing MCP client settings are preserved; failed registrations are reported as incomplete.
- Remove the separate `install` command. Native Messaging registration is internal to `setup`, with no extension ID or unpacked assets required for normal use.
- Make `doctor` a read-only, human-readable connection check (`--json` for structured output). Diagnose missing or invalid registrations instead of checking local extension build artifacts.
- Keep unpacked extension loading in the developer guide. Add isolated setup E2E coverage for registration, reruns, repair, Native Messaging, and MCP connectivity.

## 0.0.10 — 2026-09-20

- **Fix: `SyntaxError: Illegal return statement` on any fetchJson-based adapter** (e.g. `sites.twitter.bookmarks()`).
  `evaluateWithArgs` built a bare `{ …return… }` block, but the page evaluates the string via CDP `Runtime.evaluate`
  as a script, where a top-level `return` is illegal. It now emits an async IIFE. (Extension unchanged — stays 0.0.9.)

## 0.0.9 — 2026-09-20

- **New adapter architecture — path-addressed, self-describing modules over a source loader.** An adapter is now just a
  file `adapters/<site>/<command>.js` that `export default defineAdapter({ description, access, args, run })`; the file
  path is its identity and the module is its definition. There is no manifest and no global registry: a `SourceLoader`
  lists adapters by directory, imports them on demand, and keeps a small mtime-keyed index for search. Sources are an
  ordered list (built-in `adapters/` + the user's `~/.opencli-mcp/adapters/`), a later source overriding an earlier one
  — so built-in adapters and `tools.define` outputs are one mechanism.
- **The adapter interface is the agent's own object model.** `run(ctx)` receives `{ tab, args, sites, recon }` — the same
  surface an agent drives in the `js` tool. No CDP shadow page, no pipeline DSL, no columns, `access` is the only safety
  field, args are snake_case, and paging is `{ rows, nextCursor }`.
- **`@opencli-mcp/adapter-sdk`** carries the contract (defineAdapter + errors + the tab interface), so the corpus is
  separable and independently versionable.
- **Curated built-in adapters, all API-first (never DOM when an API exists):** twitter (44 commands),
  bilibili (20, incl. WBI signing), reddit (20). Writes go through each site's API and the runtime's approval flow.
- Removed the vendored OpenCLI command corpus and the CLI-projection layer (archived on branch corpus-archive-2026-09-19).

## 0.0.8 — 2026-09-19

- **The client channel survives host restarts (fix "Transport closed").** The Chrome-spawned host dies whenever the
  extension's Native port drops (an extension reload/update, a crash, or the service worker being replaced). The stdio
  launcher used to exit on that drop, permanently killing the client's MCP channel (Codex/Claude don't auto-reconnect a
  dead server). The launcher now keeps the channel up and reconnects to the host on demand — re-reading the fresh
  port/token a respawned host writes — and returns a retryable `host_unavailable` while the host is briefly down.
  Combined with the extension's existing auto-reconnect, the channel self-heals after a reload instead of going
  "Transport closed". See docs/design/host-resilience-2026-09-19.md for the architecture review behind this.

## 0.0.7 — 2026-09-19

- **Fix a CSP error on strict sites.** The favicon-badge feature rewrote the page favicon to a `data:` SVG, which pages
  with a strict `img-src` CSP (e.g. Hacker News) block — logging a Content-Security-Policy violation from the content
  script on every such page. Removed the favicon badge (it was decorative; agent tabs are marked by the named tab group
  and the cursor overlay). Reload the extension to clear existing errors.

## 0.0.6 — 2026-09-19

- **We own the site corpus.** The OpenCLI adapter corpus (1387 adapters + manifest) and its runtime are vendored into
  `vendor/opencli/` and consumed via a local `file:` dependency — git-tracked and editable, no pull from upstream.
- **One engine, no shadow.** `ExtensionPage` no longer extends OpenCLI's `CDPBasePage`; every adapter now runs on the
  single Playwright injected-script engine (the second locator/AX engine is gone). The corpus-used methods (wait,
  autoScroll, interceptors, fetchJson, snapshot→aria, …) are served on our transport.
- **Agent-friendly output formats.** One result envelope everywhere — `{ok:true,…}` / `{ok:false,error:{code,message,
  hint?,…}}` with an in-band `ok`; `js` errors now carry the same branchable envelope; `tab_act` returns only what
  changes the next move (full telemetry stays in the trace); every actionable error carries a next-step hint; results
  are compact JSON and no longer double-sent as structuredContent.
- **Leaner startup.** The always-on instructions bundle is ~21% smaller (mechanics moved to on-demand docs; safety
  de-duplicated; the site catalogue is now a lookup doc) with no capability or safety content lost.
- **New icon.**

## 0.0.5 — 2026-09-19

- **MCP 2026-07-28 (v2 SDK).** Migrated to `@modelcontextprotocol/server`/`core`/`client`/`node` 2.0.0: stateless HTTP
  via `createMcpHandler`, subscription-bus list-changed notifications, output schemas, and tool icons.
- **Native confirmations via MRTR.** Human-in-the-loop for write site commands now uses `input_required`
  (multi-round-trip): the tool call pauses, the client collects the user's approval, and it resumes — one handler serves
  both protocol eras. Replaces the elicitation path that threw under 2026-07-28.
- **Progress & cancellation** are forwarded again through the stdio launcher for long browser ops (and restored for
  site commands).
- **Signer/replay hook for signed endpoints.** `tab.cookie(name)` reads a per-request token at replay; `tools_compile`
  re-reads csrf/xsrf headers from the cookie automatically and names computed signatures (wbi, x-s) in a warning instead
  of freezing dead values.
- **One error vocabulary.** Corpus/adapter error codes are normalized to the object model's lowercase families, so a
  model branches on a single vocabulary.
- **Leaner by design.** Removed dead/over-built machinery found in a first-principles audit: the unused docs-gating
  subsystem, a recon secret scanner, the single-browser "fleet" API, dead tab-mark methods, an unused hooks system, and
  stealth injection on every navigation (a no-op driving the user's own Chrome). Recon no longer runs as a hidden side
  effect of reading network requests; docs are memoized; the cursor overlay never blocks input; the write policy is
  in-memory only.

## 0.0.4 — 2026-09-18

- **API-first freezing.** Every session tab is captured from attach; `tools_compile` freezes the JSON request that
  actually carried the data (method, contract headers and body, inputs parameterized; per-request tokens and credentials
  are named, not frozen) instead of scraping the DOM, and falls back to UI steps with an explanation. `recon.discover`
  candidates are returned by `tab.network.read()` by default. Captured evidence lives in its own bounded store, never in
  the step trace.
- **Stable observe refs.** `eN` refs are pinned to the element and survive a node inserted above them, so a held ref does
  not break and the diff stays clean.
- **One transport.** Local and remote clients use the same loopback HTTP endpoint with a bearer token; default port 19991.
- **One-command, client-agnostic setup.** `opencli-mcp setup` writes the host manifest, registers with Claude Code and
  Codex when their CLIs are present, prints the standard config for any other client, and opens `chrome://extensions`.
- **New extension icon.**
- **Hardening (architecture review).** Frozen-tool code generation is injection-safe; the network dedup key is stable and
  bounded; the stable-ref map is pruned everywhere; harvesting can never fail a step; the site executor reads the error
  envelope at its real shape; dead fields and stale docs removed.

## 0.0.3 — 2026-09-18

- The extension ID is fixed by the project: the public key lives in `extension/manifest.json`, so the ID is
  `bpjiolaihhdecffckoljgckkcbglbpih` on every machine (and will stay so on the Chrome Web Store). The per-machine key
  file, manifest patching and build-time key preservation are gone. Releases ship an extension zip that can be loaded
  from anywhere.
- `setup` prints the standard MCP configuration for any client instead of registering with one.
- Default port 19991; local and remote clients use the same loopback HTTP endpoint with a bearer token.

## 0.0.2 — 2026-09-18

- `opencli-mcp setup`: the first run in one command — writes the host manifests and the stable extension key, prints
  the MCP configuration any client accepts (stdio command, or the HTTP endpoint and token location), opens
  chrome://extensions with the unpacked-extension path on the clipboard, and waits until the extension connects.
- One home: the `OPENCLI_MCP_HOME` / `OPENCLI_MCP_TOOLS_DIR` overrides are gone; state is `~/.opencli-mcp`, defined
  tools live in `~/.opencli-mcp/tools`, the extension build keeps the key from the existing dist manifest.
- Chinese project guide `docs/guide.zh-CN.md` (architecture, install, hosting, usage, lifecycle, freezing flows,
  configuration, troubleshooting, development and release).
- README: stale `css` target and `session.name()` mentions removed.

## 0.0.1 — 2026-09-18

First release. opencli-mcp is an MCP-native browser runtime for your logged-in Chrome: a Chrome-spawned native host
plus an MV3 extension, driven by agents through one object model.

**Browser operation, step by step (Codex-style)**
- One engine: Playwright's injected script runs in the extension's isolated world; observe refs (`eN`), `find`, `act`,
  site adapters and frozen tools all resolve targets through it.
- `tab.observe`: accessibility snapshot with `[ref=eN]` refs, semantic diff against the previous observe, viewport
  filter, focused element, credential redaction.
- `tab.act`: wait + act in one call — strict resolution (several matches only when one is visible), actionability
  states, scroll into view, hit-test, real CDP mouse/keyboard input, navigation wait, settle. `within` scoping,
  frame chains (same-origin, srcdoc and cross-origin OOPIF), native dialogs, console and network capture, downloads,
  file uploads through the file chooser.
- Tabs are the user's: claim by id/url/title (fail-closed), agent tab groups, cursor overlay and badges, `finalize`
  with `deliverable` / `handoff`, automatic finalize on session end; handoff tabs can be claimed back later.
- `js` code mode over the full object model (`agent.browsers`, `browser.tabs/user/capabilities`, `tab.*`, `sites`,
  `recon`, `tools`, `session`), plus a small set of typed entry tools. The API reference is generated from the
  TypeScript declarations and shipped in `browser.documentation()`.

**Freezing explored flows into tools**
- `tools.define` takes the function you just ran in `js`; `tools_compile` drafts one from the session trace —
  network-first (`tab.fetchJson`), else `tab.goto/act/expect` with the locator intent you used and the checkpoints
  you asserted; one-time refs and structural CSS are reported in `warnings`.
- Frozen tools run on the same object model and fail with structured `error.details` (step, label, state, expect).
- The OpenCLI site corpus (1200+ commands) is available through `sites.<site>.<command>()` and `site_run`.

**Hosting**
- stdio launcher for Claude Code / Cursor / Claude Desktop; loopback Streamable HTTP with a bearer token for cloud
  agents; `install` writes the Native Messaging manifest and a stable extension key; `doctor` checks the chain.
- One error model everywhere: `code`, `message`, `hint`, structured data (`docs/errors.md`).
