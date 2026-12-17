# BrowserMCP 中文指南

BrowserMCP 是一个连接到真实 Chrome 的 MCP browser service。Chrome extension 负责 tab、CDP 和页面操作；本地 host 把这些能力提供给 MCP client。Agent 写的是 Playwright 风格的代码，模型本来就熟悉。

## 安装

需要 Node.js 22+、Google Chrome 和一个 MCP client。

1. 从 [Chrome Web Store](https://chromewebstore.google.com/detail/browsermcp-connector/lnaoghmfcdnbhgcihkakfobckmfhllkg) 安装 **BrowserMCP Connector**。
2. 在终端运行 `npm install -g @jackwener/browsermcp`，然后运行 `browsermcp setup`。
3. 按提示选择要配置的 MCP client。重启或重新连接 client 后即可使用。`browsermcp doctor` 只检查启动依赖与连接状态，不修改配置。

`setup` 注册 Chrome Native Messaging host，按你的选择配置 MCP client，并等待 extension 连接。所选 client 的 `browsermcp` entry 会更新为固定的 launcher 路径，其他 server entry 保持不变。Homebrew 同一 formula 内升级时，launcher 使用稳定的 `opt` 路径；切换 Node 安装或移动 package 后，重新运行 setup 即可更新启动路径。它不会自动安装 **BrowserMCP Connector**。详细选项与排障步骤见 [安装说明](setup.md)。

使用 DeepSeek Harness (`dsh`) 时，先运行 `browsermcp setup --clients none`，再运行 `dsh plugin --profile web add @jackwener/browsermcp`。主包内的 bundle 通过 dsh 自带的 MCP client 接入 browser service；具体说明见 [dsh 安装步骤](setup.md#deepseek-harness-dsh)。

使用 OpenCode 时，运行 `browsermcp setup --clients opencode`；使用 Pi 时，先安装 `pi-mcp-adapter`，再运行 `browsermcp setup --clients pi`。具体见 [OpenCode 与 Pi 安装步骤](setup.md#opencode)。

## Browser 工作流

Agent 只有四个工具：`browser_run_code`、`browser_snapshot`、`browser_tabs`、`browser_docs`。主入口是 `browser_run_code`：里面写的就是 **Playwright 的 API**，`page` 是本会话的当前 tab（会话里还没有 tab 时，`await page.goto(url)` 会新开一个），`context`、`expect` 也和 Playwright 一致：

- 定位和操作：`await page.getByRole('button', { name: '保存' }).click()`、`await page.getByLabel('邮箱').fill('a@b.c')`；快照里的元素用 `await page.getByRef('e12')`。
- 观察：`browser_snapshot` 或 `await page.ariaSnapshot()`，返回带 ref（`[ref=e12]`）的可访问性树，iframe 内容内联在 iframe 那一行下面。
- 校验：`await expect(page.getByText('已保存')).toBeVisible()`，会自动等待。
- 一次调用可以做很多步；变量跨调用保留。Playwright 有而这里没实现的成员会报 `not_supported` 并给出替代写法。
- 每次调用后看 `### Changes`：新开的 tab、跳转、对话框、下载、登录墙，以及没有任何效果的操作（`effect: none`）。

借用用户已经打开的 tab：`await user.tabs({ query: '…' })` 查找，`await user.claim({ tabId })` 或 `{ active: true }` 接管，它就成为 `page`。完成后用 `browser_tabs {action:"finish"}`（代码里 `await session.finish()`）：agent 自己开的 tab 关闭，借用的 tab 原样还给用户；需要留给用户的用 `keep` 标记为 `deliverable`。详见 [页面与 tab](tabs.md)。

站点知识（入口、接口、注意事项）由宿主应用维护（例如 Kaze 的 site.md），BrowserMCP 不再内置站点适配器。

## 架构与开发

```text
MCP client → stdio launcher → local host ⇄ Chrome extension → website
                                   Native Messaging
```

MCP client 通过 stdio 连接 launcher，launcher 通过本地 Unix domain socket（Windows 使用 named pipe）连接 host，不提供远程 MCP 或 HTTP 服务。host 由 Chrome 通过 Native Messaging 启动；extension 管理 tab lease、CDP 附着和虚拟光标。每个 MCP client 使用独立的 tab 与 JavaScript session，避免相互清理。`src/mcp/js-playwright.mjs` 是 agent 看到的 Playwright API，`src/api/pw-host.ts` 把每个调用落到引擎上，`src/mcp/server.ts` 暴露四个 MCP 工具。

开发构建与测试命令见 [README](../README.md#development)。Browser 操作的错误代码见 [错误说明](errors.md)，API 见 [生成的参考](api-reference.md)。

## 本地配置

数据、配置与用户 adapters 使用 `~/.browsermcp`，launcher 为 `~/.browsermcp/bin/browsermcp-launcher`（Windows 使用 `.cmd`）。运行 `browsermcp setup` 注册新路径。旧目录、环境变量和 adapter import 别名不会继续使用；旧 MCP client entry 需要手动移除。adapters 使用 `@jackwener/browsermcp/adapter-sdk`。
