## Pages and tabs in detail

- `page` becomes another page when you open one (`page.goto` on an empty session, `context.newPage()`), borrow one (`user.claim`), select one (`browser_tabs {action:"select", tabId}`) or call `page.bringToFront()`. Your own variables (`const results = await context.newPage()`) keep their page.
- `context.pages()` lists this session's pages. `browser_tabs {action:"list"}` lists them with indexes, plus the user's open tabs with their tabId.
- Give a borrowed tab back before finishing with `session.release(page)`.
- Cleaning up tabs in the user's browser: `user.tabs()` marks what an ended agent session left behind as `origin: 'agent'`. Close with conditions, so a tab the user is looking at (in any window or split view), pinned or navigated meanwhile stays: `await user.close(left.map(t => ({ tabId: t.tabId, expect: { url: t.url, visible: false, pinned: false, origin: 'agent' } })))`; `failed` says why a tab was kept.
- Popups and new tabs a click opens: start `page.waitForEvent('popup')` before the click. They also show in `### Changes` → opened.
- Finishing: `keep` takes `as: 'deliverable'` (stays open for the user) or `as: 'handoff'` (stays yours for your next turn). Mark early with `session.keep(page, 'deliverable')`.
- Closing the MCP connection releases handoff pages. Resetting JavaScript (`reset: true`) leaves tabs open. An idle session is finished after an hour.
- Browser organization (tab groups, windows, bookmarks, history, downloads) goes through `chrome.call(method, args)`; see the `capabilities/chrome` topic.
