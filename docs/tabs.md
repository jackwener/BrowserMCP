## Pages, the user's tabs, and finishing

- `page` is this session's current page at the start of every `browser_run_code` call. It becomes another page when you open one (`page.goto` on an empty session, `context.newPage()`), borrow one (`user.claim`), select one (`browser_tabs {action:"select"}`) or call `page.bringToFront()`. Your own variables (`const results = await context.newPage()`) keep their page.
- `context.pages()` lists this session's pages. `browser_tabs {action:"list"}` lists them with indexes, plus the user's own open tabs with their tabId.
- Pages you open appear in the user's browser in the background, in a group named after the session (`await session.name('🔎 Flight search')`).
- Borrowing: `await user.tabs({ query: 'github' })` finds the user's tabs (a substring of URL or title); `await user.claim({ tabId })` or `{active: true}` makes one `page`. It is the user's tab: do not close it unless asked; give it back with `session.release(page)` or at finish.
- Popups and new tabs a click opens: start the wait first — `const popup = page.waitForEvent('popup'); await link.click(); const p = await popup;`. They also show in `### Changes` → opened.
- Finishing: `browser_tabs {action:"finish"}` / `await session.finish({ keep: [{ page, as: 'deliverable' }] })`. Pages you opened close; borrowed tabs return to the user, left as they are; `deliverable` pages stay open for the user; `handoff` pages stay yours for your next turn. Mark early with `session.keep(page, 'deliverable')`.
- Closing the MCP connection releases handoff pages. Resetting JavaScript (`reset: true`) leaves tabs open. An idle session is finished after an hour.
- Browser organization (tab groups, windows, bookmarks, history, downloads) goes through `chrome.call(method, args)`; see browser_docs {topic:"capabilities/chrome"}.
