# BrowserMCP

**A browser service for MCP agents, connected to the Chrome you're already logged into.**

BrowserMCP lets MCP clients observe and operate your Chrome tabs through a local extension and host.

[![npm](https://img.shields.io/npm/v/@jackwener/browsermcp)](https://www.npmjs.com/package/@jackwener/browsermcp)
[![Chrome Web Store](https://img.shields.io/badge/Chrome_Web_Store-Install_extension-4285F4?logo=googlechrome&logoColor=white)](https://chromewebstore.google.com/detail/browsermcp-connector/lnaoghmfcdnbhgcihkakfobckmfhllkg)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22-339933)](package.json)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

[Quick start](#quick-start) · [Usage](#usage) · [Documentation](#documentation) · [中文指南](docs/guide.zh-CN.md)

## What you can do

- **Work with logged-in websites.** Search, read pages, fill forms, and navigate through your existing browser session.
- **Keep browser work organized.** Agent-created tabs live in named groups and are cleaned up after use. Tabs borrowed from the user are never closed by session cleanup.

Works with MCP clients including Claude Code, Codex, OpenCode, Cursor, Claude Desktop, DeepSeek Harness (`dsh`), and Pi (with `pi-mcp-adapter`). Agents use a persistent JavaScript REPL for browser work.

The npm package is `@jackwener/browsermcp`; the command is `browsermcp`.

## Quick start

You need **Node.js 22 or newer**, **Google Chrome**, and an **MCP client**. The local host also supports Chromium-based browsers such as Edge and Brave; see [installation details](docs/setup.md).

### 1. Install the Chrome extension

[**Install BrowserMCP Connector from the Chrome Web Store →**](https://chromewebstore.google.com/detail/browsermcp-connector/lnaoghmfcdnbhgcihkakfobckmfhllkg)

For an extension version ahead of the Web Store, download the **manual-install zip** from [GitHub Releases](https://github.com/jackwener/browsermcp/releases) and follow the [manual installation steps](docs/setup.md#manual-extension-installation).

### 2. Install the npm package and set up the connection

```bash
npm install -g @jackwener/browsermcp
browsermcp setup
```

Keep Chrome open. `setup` connects the extension to the local program, asks which MCP clients to configure, registers only your selection, and checks the browser connection. If you have not installed the extension yet, it opens the Chrome Web Store for you.

For **Cursor, Claude Desktop, and other MCP clients**, choose `manual` and copy the configuration printed by `setup` into your client's MCP settings. It uses absolute paths so desktop apps can find the program.

For **OpenCode**, run `browsermcp setup --clients opencode`. It adds a global MCP entry while preserving your other settings.

For **DeepSeek Harness (`dsh`)**, run `browsermcp setup --clients none`, then add the same npm package to your dsh profile:

```bash
dsh plugin --profile web add @jackwener/browsermcp
```

Restart `dsh web`. The package's dsh bundle uses dsh's MCP client to connect to the browser service. See the [dsh setup details](docs/setup.md#deepseek-harness-dsh).

For **Pi**, install `pi-mcp-adapter`, then run `browsermcp setup --clients pi`. See the [Pi setup steps](docs/setup.md#pi).

### 3. Start using it

Restart or reconnect your MCP client, then ask:

> Use BrowserMCP to read the top five Hacker News stories and summarize them with links.

You can rerun `browsermcp setup` to repair the browser registration or select newly installed clients to configure. Selected clients have their `browsermcp` entry updated to a stable launcher; other server entries are preserved. The launcher follows Homebrew upgrades within the same formula. If Node or the package moves, rerun setup. For a read-only startup and connection check, run `browsermcp doctor`.

Connection issues? See [troubleshooting](docs/setup.md#troubleshooting).

## Local configuration

Data and configuration live in `~/.browsermcp`. The launcher is `~/.browsermcp/bin/browsermcp-launcher` (`.cmd` on Windows). Run `browsermcp setup` to register it with Chrome and your selected MCP clients.

This is a fresh configuration: old directories and environment variables are not used. Remove obsolete MCP client entries manually.

## Usage

Tell your agent what you want to do; it discovers and calls the MCP tools. For example:

- “Open Hacker News, read the newest stories, and keep the most useful page open for me.”

The agent gets four tools:

| Tool | What it does |
|---|---|
| `browser_run_code` | Runs JavaScript with **Playwright's API**: `page` is the current tab, with `context` and `expect`; plus `user` (the user's own tabs), `session` (finish, keep), `chrome` (chrome.* APIs) |
| `browser_snapshot` | The current page as an accessibility tree with refs (`[ref=e12]`) |
| `browser_tabs` | This session's pages and the user's open tabs: list, new, select (borrow), close, release, finish |
| `browser_docs` | The guide, the API reference, topics, and connection status |

Agent-facing docs come in three layers, each written once: short server instructions (always in context: the tools, the rules, a pointer to the guide); the `browser` skill, served through the [MCP Skills extension](https://modelcontextprotocol.io/extensions/skills/overview) (`skill://browser/SKILL.md` with topics under `references/`), which clients such as Claude Code load when the model needs it; and `browser_docs`, which returns the same guide and topics to clients without skill support.

```js
await page.goto('https://news.ycombinator.com/newest');
const stories = await page.locator('.titleline > a').allInnerTexts();
await page.getByRole('link', { name: 'More', exact: true }).click();
await expect(page).toHaveURL(/newest\?next=/);
stories.slice(0, 10);
```

Models already know Playwright, so they write this correctly the first time; what this runtime does not implement fails with `not_supported` and names the alternative. Variables persist across calls; one call can do many steps. To work in a tab the user has open: `await user.claim({ active: true })` makes it `page`. Finish with `browser_tabs {action:"finish"}`: pages the agent opened close, borrowed tabs go back to the user.

See the [instructions the agent always gets](docs/instructions.md), the [guide](docs/guide.md) (the skill), the [API reference](docs/api-reference.md) (generated from Playwright's own types) and [pages and tabs](docs/tabs.md).

## How it works

```text
MCP client → browsermcp launcher → local host ⇄ Chrome extension → website
                stdio              Native Messaging             your session
```

Chrome starts the local host through Native Messaging. The extension operates browser tabs using Chrome's debugger APIs and Playwright's injected locator engine. The host exposes browser operations through MCP.
Each MCP client connection has its own tab and JavaScript session, so one client's cleanup does not close another client's tabs.

The MCP launcher can start before Chrome. It keeps the client connection open and reconnects when the Chrome-owned host appears or restarts. Browser operations use that host; run `browsermcp doctor` if it stays unavailable.

Connections are local-only: standard MCP stdio to the launcher, then Unix domain socket (macOS/Linux) or named pipe (Windows) to the host. No port or token configuration. See [browser selection and configuration](docs/setup.md#local-connections-and-browser-selection).

## Browser access and permissions

The extension requests browser permissions including `debugger`, `cookies`, and access to all URLs so it can operate logged-in sites. Connected agents can act with the access available in your browser session.

## Documentation

| Guide | Contents |
|---|---|
| [Installation and configuration](docs/setup.md) | Source installs, browser profiles, local connections, settings, troubleshooting |
| [中文指南](docs/guide.zh-CN.md) | Chinese project overview and detailed usage |
| [Agent instructions](docs/instructions.md) | What the agent is always told: tools and rules |
| [Agent guide](docs/guide.md) | The `browser` skill: what differs from Playwright, with examples |
| [API reference](docs/api-reference.md) | Supported Playwright members and BrowserMCP's objects (generated) |
| [Pages and tabs](docs/tabs.md) | The current page, borrowing user tabs, popups, finishing |
| [Errors](docs/errors.md) | Error codes and recovery |

## Development

```bash
git clone https://github.com/jackwener/browsermcp.git browsermcp
cd browsermcp
npm install
npm run typecheck
```

`npm install` builds the project through its `prepare` script. To connect a development build to Chrome, follow [the unpacked-extension instructions](docs/setup.md#from-source).

```bash
npm run build:ext        # rebuild the extension
npm test                 # core regression tests
npm run smoke:setup      # isolated setup and Native Messaging end-to-end check
npm run smoke:feedback   # real Chromium + extension: what an agent observes, does and verifies
npm run smoke:observation  # real Chromium + extension: frames, shadow DOM, refs, reads, pagination
npm run smoke:native     # real Chromium + extension through MCP, the REPL and the native bridge
```

The three real-browser checks need Chromium (`BROWSERMCP_TEST_CHROMIUM` to point at it) and run without a display with `BROWSERMCP_TEST_HEADLESS=1`.

Keep the automated suite focused on MCP browser flow, REPL persistence and interruption, connection recovery, session isolation, and tab cleanup. Prefer these integration checks over implementation-detail assertions. Run the tests relevant to your change. `npm run check` runs typecheck, build, and the full test suite when a broader check is needed. For browser changes, run the three real-browser checks. `docs/api-reference.md` is generated during the build; update its TypeScript source rather than editing the generated file.

Maintainers: use the [release workflow](docs/releasing.md) to publish the npm package and GitHub Release.

Found a bug or have a feature request? [Open an issue](https://github.com/jackwener/browsermcp/issues). See [CHANGELOG.md](CHANGELOG.md) for release history.

## License and credits

[Apache-2.0](LICENSE). Some browser helpers were adapted from [OpenCLI](https://github.com/jackwener/OpenCLI); no OpenCLI dependency or compatibility layer is required. Uses [Playwright](https://github.com/microsoft/playwright)'s injected locator engine.

### Native browser APIs

Besides Playwright's `page`, code can use `chrome.call(method, args)` for chrome.* extension APIs (`chrome.describe("tabs.query")` shows a signature), `context.newCDPSession(page)` for the page's Chrome DevTools Protocol, and `chrome.watch(event)` for bounded event subscriptions. See [the native capabilities guide](docs/capabilities/chrome.md).

For development, `npm run smoke:native` runs these flows in a disposable Chromium profile after a build. Set `BROWSERMCP_SMOKE_CHROME` to a Chromium executable when it is not available in the local Playwright cache. It does not modify the everyday browser profile or native-host registration.
