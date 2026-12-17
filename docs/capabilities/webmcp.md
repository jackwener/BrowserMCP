## Page tools (WebMCP)

Some pages register their own tools through `navigator.modelContext`. `await webmcp.list(page)` returns their names and descriptions; `await webmcp.list(page, { name })` the full schema of one; `await webmcp.call(page, name, input)` runs it in the page. A page tool does what the site intends, so prefer it to driving the same flow by clicks.
