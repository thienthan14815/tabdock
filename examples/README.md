# Examples

Small client programs for a Tabdock server. The [user guide](../docs/guide/README.md) runs them in
Steps 13, 14 and 18.

| File                               | What it shows                                                                           |
| ---------------------------------- | --------------------------------------------------------------------------------------- |
| [`puppeteer.mjs`](puppeteer.mjs)   | Connect with Puppeteer over the DevTools protocol, open a page and read from it.        |
| [`playwright.mjs`](playwright.mjs) | The same with Playwright's own protocol.                                                |
| [`live-view.mjs`](live-view.mjs)   | Ask for a live-view link and keep the page open so a person can watch it and take over. |
| [`shared.mjs`](shared.mjs)         | Where the two settings below are read.                                                  |

Start the server, then run an example from the project folder:

```sh
node examples/puppeteer.mjs
node examples/playwright.mjs
node examples/live-view.mjs 60   # keeps the page open for 60 seconds
```

| Setting         | Default                           | Meaning                                   |
| --------------- | --------------------------------- | ----------------------------------------- |
| `TABDOCK_WS`    | `ws://127.0.0.1:3000`             | WebSocket address of the server.          |
| `TABDOCK_TOKEN` | contents of `.tabdock-data/token` | The API token, as the user guide sets up. |

The link `live-view.mjs` prints carries its own secret and works only for the time you asked for.
Do not post it in public.
