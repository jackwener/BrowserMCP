# Pending browser decisions
A js result carries pending: [...] while the browser waits on something: js_dialog, file_chooser, extension_install, permission, http_auth, certificate_error, external_protocol, device_chooser (a page asks for a serial, HID, USB or Bluetooth device).
Each item: { id, kind, title, detail, choices, fields, tab, tabId }. choices are the allowed answer.choice values; fields are the other answer keys with their type and whether required.
browser.pending.list() returns the current items; browser.pending.resolve(id, answer) answers one and returns { resolved, pending }.
Examples: resolve(id, { choice: 'accept' }) for a confirm; resolve(id, { choice: 'accept', text: 'name' }) for a prompt; resolve(id, { choice: 'select', files: ['/abs/report.pdf'] }) for a file chooser (cancel leaves the input empty); resolve(id, { choice: 'allow' }) for a permission; resolve(id, { choice: '<device id from choices>' }) or { choice: 'cancel' } for a device chooser; http_auth takes the username/password fields it lists.
A dialog blocks its page until it is answered. A file chooser does not block; the input stays empty until answered.
A tab.act({ kind: 'upload', target, files }) on a known file input needs no chooser; use pending only when a custom button opens one.
pending_not_found: it was answered or went away (the user answered it, the page navigated); list again. pending_resolve_failed: the browser could not apply the answer; list again before retrying.
Items the user must confirm in person (Touch ID, system password, security key) are not answerable here; tell the user what to confirm and wait.
