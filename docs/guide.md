# Working in the user's browser

`browser_run_code` runs JavaScript with Playwright's API against the user's real browser and logged-in profile. Write it as you would write Playwright; this guide covers only what is different here. Members Playwright has but this runtime lacks fail with `not_supported` and name the alternative.

## The session

- `page` is this session's current tab at the start of every call. With no tab yet, `await page.goto(url)` opens one. Pages you open appear in the user's browser as background tabs in a group named after the session (`await session.name('Flight search')`).
- The user's own tabs: `await user.tabs({ query: 'github' })` finds them (substring of URL or title), `await user.claim({ tabId })` or `user.claim({ active: true })` makes one your `page`. It is the user's tab: do not close it unless asked.
- Finish with `browser_tabs {action:"finish"}` or `await session.finish({ keep: [{ page, as: 'deliverable' }] })`. Pages you opened close, borrowed tabs go back to the user as they are, `deliverable` pages stay open for the user.
- The REPL: top-level `await`; variables persist across calls (keep large data in them and return only what the next decision needs); the result is the last expression, or what a top-level `return` returns (such a cell runs as a function, so its own variables do not persist); `console.log` prints; `reset: true` clears variables, not tabs.

## Results

Each call returns `### Result` (or `### Error` with a code and a hint), then `### Changes`: tabs that opened, navigations, dialogs, downloads, login walls, and actions with `effect: none` (the page did not react: look before repeating). `### Waiting for a decision` lists what the browser is blocked on.

Snapshots (`browser_snapshot`, `await page.ariaSnapshot()`, or a locator's `ariaSnapshot()`) give each element a ref, `[ref=e12]`; refs from inside an iframe look like `f1e12`. A ref belongs to the snapshot it came from; locators by role, label or text keep working after the page changes.

## Examples

```js
// Fill and submit a form, then check it worked: one call.
await page.goto('https://example.com/signup');
await page.getByLabel('Email').fill('a@b.c');
await page.getByRole('combobox', { name: 'Plan' }).selectOption('Pro');
await page.getByRole('button', { name: 'Create account' }).click();
await expect(page.getByText('Check your inbox')).toBeVisible();
```

```js
// Work in the tab the user has in front.
await user.claim({ active: true });
await page.locator('article h2').allInnerTexts();
```

```js
// Many rows (a long list, search results, a feed): check whether the page loaded them from a JSON API.
// If so, read the data from that API instead of scrolling. page.request carries the page's cookies.
(await page.requests()).filter(r => ['fetch', 'xhr'].includes(r.resourceType())).map(r => `${r.method()} ${r.url()}`);
// then e.g. for (let p = 1; p; ) { const j = await (await page.request.get(`/api/items?page=${p}`)).json(); rows.push(...j.items); p = j.next; }
```

```js
// No JSON API: scroll the element that scrolls, collect by key until nothing new (lists load or recycle rows).
const list = page.getByRole('feed');
const rows = new Map();
for (let idle = 0; idle < 3;) {
  const before = rows.size;
  for (const t of await list.getByRole('article').allInnerTexts()) rows.set(t.slice(0, 80), t);
  idle = rows.size === before ? idle + 1 : 0;
  await list.evaluate(el => el.scrollBy(0, el.clientHeight * 0.8));
  await page.waitForTimeout(300);
}
[...rows.values()];
```

```js
// A link that opens a new tab; a confirm() dialog on the current page.
const popup = page.waitForEvent('popup');
await page.getByRole('link', { name: 'Open report' }).click();
const report = await popup;
page.on('dialog', d => d.accept());
await page.getByRole('button', { name: 'Delete' }).click();
```

## When something blocks

- A login wall or captcha: if a password manager or passkey extension prompt is shown on the page, interact with it directly; call `await session.reportIssue(page, 'auth_required')` and tell the user which tab needs them only when human unlock, biometrics, captcha, or manual credentials are required.
- `strict mode violation`: the locator matched several elements, listed with refs. Pick one with `page.getByRef`, `.filter({ hasText })`, a container, or `.first()`.
- Other error codes and what to do: the `errors` topic.

Secret field values (password, one-time code, card number and security code fields) are removed from every result as `[redacted secret]`, however they were read, including URL-encoded copies. A value seen once stays redacted for the session.
