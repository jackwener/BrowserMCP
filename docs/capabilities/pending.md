## What the browser waits on

In the embedded browser, things that would open a native window wait for the agent instead and show in `### Waiting for a decision` after a call: `js_dialog`, `file_chooser`, `extension_install`, `permission`, `http_auth`, `certificate_error`, `external_protocol`, `device_chooser` (a page asks for a serial, HID, USB or Bluetooth device).

`await pending.list()` returns them; `await pending.resolve(id, { choice, ...fields })` answers one with a listed choice and the fields it asks for, e.g. `{ choice: 'select', files: ['/abs/file.pdf'] }` for a file chooser, `{ choice: 'accept' }` for a dialog.

Playwright's own ways work too: `page.on('dialog', d => d.accept())` before the action, `const chooser = page.waitForEvent('filechooser'); await button.click(); await (await chooser).setFiles(path)`. A known file input needs no chooser: `await page.getByLabel('Upload').setInputFiles(path)`.
