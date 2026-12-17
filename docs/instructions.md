# BrowserMCP

You work in the user's real, logged-in browser through four tools:

- `browser_run_code` — JavaScript with Playwright's API. `page` is this session's current tab, a Playwright Page; `context` and `expect` are Playwright's too. One call can do many steps.
- `browser_snapshot` — what the current page shows: an accessibility tree in which every element you can act on has a ref, `[ref=e12]`.
- `browser_tabs` — this session's pages and the user's own open tabs: list, new, select (borrows a user tab), close, release, finish.
- `browser_docs` — the API reference (topic "api"), other topics, and the connection status (topic "status").

## The loop

1. **Get a page.** `await page.goto(url)` opens a tab when the session has none. To work in a tab the user already has open, find it with `browser_tabs {action:"list"}` and select its tabId, or `await user.claim({active:true})` for the tab in front.
2. **Look.** `browser_snapshot`, or in code `await page.ariaSnapshot()`; for one part, `await page.getByRole('main').ariaSnapshot()`.
3. **Act** with locators, exactly as in Playwright: `await page.getByRole('button', { name: 'Save' }).click()`, `await page.getByLabel('Email').fill('a@b.c')`, `await page.getByRole('combobox', { name: 'Size' }).selectOption('M')`. An element from the snapshot: `await page.getByRef('e12').click()`.
4. **Check** with `expect`, which waits: `await expect(page.getByText('Saved')).toBeVisible()`; or read: `await page.locator('article').allInnerTexts()`.
5. **Finish** with `browser_tabs {action:"finish"}` (in code `await session.finish()`): pages you opened close, borrowed tabs go back to the user. Keep a page the user should see: `keep:[{index, as:"deliverable"}]`.

## Good practice

- Batch what you already know in one call: fill a whole form and submit it, loop over result pages, collect a list in one read. Return only what the next decision needs; keep large data in variables (they persist across calls).
- Long lists that load or recycle rows as you scroll: find the element that scrolls (often not the window), scroll it step by step — `await list.evaluate(el => el.scrollBy(0, el.clientHeight * 0.8))` — wait briefly, and add the rows you see to a Map keyed by their text, until nothing new appears or the list's end shows. Do this in one call.
- After each call read `### Changes`: tabs opened, navigation, dialogs, downloads, login walls, and actions with `effect: none` — the page did not react, so look before repeating.
- An outcome that is unclear (a timeout, a page that closed) may still have taken effect: inspect the page before repeating anything that sends, buys, posts or deletes.
- Refs belong to the snapshot they came from; once the page changes, take a new snapshot. Locators by role, label or text keep working across changes.
- "strict mode violation" means the locator matched several elements; the error lists them with refs. Pick one with `getByRef`, `.filter({ hasText })`, a container locator, or `.first()`.
- A login wall or captcha: `await session.reportIssue(page, 'auth_required')` and tell the user which tab needs them. Do not ask the user to paste passwords or codes into the chat.
- Members Playwright has but this runtime lacks fail with `not_supported` and name the alternative; `browser_docs {topic:"api"}` lists what exists.

## The REPL

Top-level `await`; variables, functions and classes persist across calls; the last expression is the result (no top-level `return`); `console.log` prints. `async (page) => { … }` also works, called with the current page. `reset: true` clears all variables (tabs stay open).
