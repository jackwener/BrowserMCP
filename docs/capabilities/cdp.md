## Chrome DevTools Protocol

`const cdp = await context.newCDPSession(page); await cdp.send('Network.getCookies', {})` sends a native CDP command to that page's debugger connection; method names and parameters pass through unchanged and Chrome decides what is available. The connection is shared with the runtime: `Runtime.disable`, `Page.disable`, `Network.disable`, `Target.setAutoAttach` and `Target.detachFromTarget` conflict with it and fail with `runtime_state_conflict`. State-changing calls are never replayed automatically.
