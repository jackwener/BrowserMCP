## Errors

Errors read like Playwright's (`locator.click: Timeout 5000ms exceeded`, `strict mode violation: … resolved to 3 elements`) and carry a `code` and a hint. What to do:

| code | meaning | do |
|---|---|---|
| `selector_ambiguous` | strict mode violation: several elements match | pick one of the listed refs with `page.getByRef`, or narrow: `.filter({ hasText })`, a container locator, `.first()` |
| `not_found`, `timeout` | nothing matched in time | take a snapshot; build the locator from what the page shows. A target inside an iframe needs `page.frameLocator('iframe')` or its ref |
| `stale_ref` | the ref is from an earlier snapshot or page | take a new snapshot |
| `not_visible`, `not_enabled`, `not_editable`, `intercepted` | the element exists but cannot take the action now (hidden, disabled, covered — the blocker is named) | dismiss the blocker or wait for the state with `expect(...)` |
| `not_delivered` | the click never reached the page | retry once; if it repeats, the element is not clickable there |
| `option_not_found` | no such `<option>` | the hint lists the options |
| `dialog_open` | an alert/confirm/prompt blocks the page | register `page.on('dialog', d => d.accept())` before the action, or answer it (pending / `page.waitForEvent('dialog')`) |
| `expectation_failed` | `expect(...)` did not hold within its timeout | the message shows expected and received; inspect the page |
| `command_outcome_unknown` | the command may have run (timeout, page closed) | inspect the page before repeating anything |
| `no_page`, `page_closed`, `page_released` | no current page, or it is gone | `page.goto(url)`, `browser_tabs` select, or `user.claim(...)` |
| `not_supported` | a Playwright member this runtime does not have | the hint names the alternative |
| `unknown_method` | not a member at all | the hint names the closest real one |
| `invalid_args` | wrong argument shape; nothing was sent to the page | fix the argument |
| `auth_required`, `blocked`, `rate_limited` (in Changes → issues) | login wall, block, 429 | `session.reportIssue(page, 'auth_required')` for the user; wait out rate limits |
| `browser_unavailable`, `host_unavailable` | no browser connected | browser_docs {topic:"status"} |
| `js_timeout`, `js_reset`, `js_busy` | the call ran too long / was reset / earlier work still running | variables were cleared on timeout and reset; inspect before retrying |
