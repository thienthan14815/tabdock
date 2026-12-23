# Architecture

This page describes how Tabdock is put together: the parts, the rules between them and the decisions
that shape the code. Read it before changing anything larger than one route.

## The idea

Tabdock owns browser processes so that its clients do not have to. A client either borrows a whole
browser over WebSocket, or asks the server to do one job with a browser and return the result. In
both cases the server starts the browser, enforces the limits and removes every trace afterwards.

```mermaid
flowchart LR
  subgraph clients [Clients]
    lib[Puppeteer, Playwright,<br/>any DevTools client]
    http[HTTP clients]
    human[A person with<br/>a live-view link]
  end

  subgraph server [Tabdock]
    direction TB
    gate[Token check, concurrency limit,<br/>queue, time limit, health check]
    ws[WebSocket proxy<br/>DevTools and Playwright protocols]
    rest[REST endpoints]
    bql[Query language]
    scrape[Web collection]
    sessions[Sessions, profiles,<br/>live view, recording]
    manager[Browser manager]
    guard[Address blocklist]
  end

  subgraph browsers [Browser processes]
    chromium[Chromium, Chrome, Edge]
    others[Firefox, WebKit]
  end

  lib -->|WebSocket| gate
  http -->|HTTP| gate
  human -->|HTTP and WebSocket| gate
  gate --> ws & rest & bql & scrape & sessions
  rest & bql & scrape --> guard
  ws & rest & bql & scrape & sessions --> manager
  manager --> chromium & others
```

## Source layout

```text
src/
  index.ts      command-line entry: load the configuration, start, handle signals
  app.ts        assembly: create the services, register the routes, start-up and shutdown
  config.ts     environment variables to one immutable Config
  errors.ts     HttpError and its subclasses, one per status code
  logger.ts     structured logging with levels; never prints secrets
  core/         HTTP and WebSocket server, router, authentication, limiter, metrics, monitor, alerts
  net/          URL checks against the blocklist, guarded fetch, local forwarding proxy
  browsers/     executable discovery, launch options, processes, BrowserManager, profile defaults
  cdp/          DevTools-protocol proxy, a minimal protocol client, the extension commands
  llm/          the optional language-model provider
  routes/       route registration by group: WebSocket, management, reference page, not provided
  rest/         the REST endpoints and the shared page-preparation pipeline
  sessions/     long-lived sessions and saved profiles
  live/         live view and recording
  bql/          the GraphQL schema, its resolvers and deep selectors
  scrape/       map, smart-scrape, crawl, batch-scrape, search and the job store
  static/       the bundled pages: API reference, live viewer, in-browser code runner
test/           integration tests against real browsers and a local fixture website
docs/           guides, the operations page and the generated compatibility table
examples/       small client programs used by the user guide
```

## Dependency rule

`core`, `net`, `browsers` and `cdp` form the foundation and never import from the feature modules
`rest`, `bql`, `scrape`, `live` and `sessions`. Feature modules do not import each other either: they
meet only through `AppServices` (`src/core/services.ts`) and the route registry. A feature that needs
another one asks for it through a service that may be `null`, and answers with a clear error when it
is.

## A request, step by step

1. **Route lookup.** The router finds the route by method and path. A path the project deliberately
   does not provide is registered too and answers `501` with the reason.
2. **Authentication.** The token is read from `?token=` or `Authorization: Bearer` and compared in
   constant time. Routes with their own credential (a session link, a live-view link) check it here,
   before the request can occupy a slot.
3. **Admission.** When health checks are on and the machine is over its limits, the answer is `503`.
   Otherwise the limiter runs the job, queues it, or refuses it with `429`.
4. **The job.** The handler validates the body against its JSON schema (unknown fields are refused),
   gets a browser from the browser manager and does its work under the session time limit.
5. **Cleanup.** The browser is asked to exit and then its whole process tree is stopped; its
   temporary profile is removed. The outcome is recorded in the metrics and the slot is released.

## Decisions that shape the code

- **Browsers are plain processes.** Chromium-family browsers are started with a random debugging
  port. The server keeps the process and its WebSocket address, not a driver connection, so a
  client's session is never shared with server code.
- **The DevTools proxy forwards frames untouched.** It parses a frame only when it carries one of
  the extension commands (`Tabdock.*`; the `Browserless.*` spelling is accepted as an alias).
  Commands the proxy sends for itself use negative ids, which never collide with a client's ids and
  whose answers are never passed on.
- **Code from a request runs in a browser, never in Node.** `/function` and `/download` load the
  caller's module into a browser page together with a browser build of the automation library, and
  that page connects back to the server through a single-use address.
- **Playwright's own protocol is forwarded as is.** Those routes start a Playwright browser server
  and relay its WebSocket, which is why client and server must use the same Playwright version.
- **One owner per resource.** Launch-option parsing, URL checking, page preparation and timing each
  live in one place. Every browser, temporary folder, socket and timer has one owner that closes it.
- **Status comes from the code.** Each route declares `stable`, `partial` or `unsupported`. The
  reference page, the OpenAPI document and [`COMPATIBILITY.md`](COMPATIBILITY.md) are generated from
  those declarations.

## Security rules

These hold everywhere in the code base. [`OPERATIONS.md`](OPERATIONS.md) explains what they mean for
whoever runs a server.

- The token is never logged and never returned; `/config` shows `<redacted>`. Generated links carry
  a session's own secret instead of the token.
- Where the server chooses what the browser opens (REST, the query language, web collection), the
  target and every request the page makes are checked against the address blocklist. WebSocket
  clients drive their browser themselves and are not filtered.
- No `eval`, `vm` or `Function` on request data in the server process. The one use of `vm`
  (`core/bounded.ts`) only puts a time limit on a fixed, built-in function.
- Regular expressions written by a caller run under a time limit; a slow one is answered with `400`
  naming the field.
- Launch flags the server owns (`--remote-debugging-*`) cannot be overridden, and environment
  variables for the browser are not accepted from clients.
- Every file path derived from request data is normalised and checked to lie inside its allowed
  root. Names inside generated archives are sanitised.
- Requests the server makes itself do not carry `Authorization`, `Cookie` or `Proxy-Authorization`
  to another origin on a redirect.
- Language-model provider keys are never passed to browser processes and never appear in logs or
  errors. Page text sent to a model is treated as untrusted data.
- Cookies, passwords and page content are not logged at the `info` level.

## The bundled pages

The API reference (`src/static/docs/`) and the live viewer (`src/static/live/`) are small static
pages with no framework, no build step and no outside requests. They share one set of design tokens
for their dark theme:

| Token            | Value                        |
| ---------------- | ---------------------------- |
| Background       | `#0f1419`                    |
| Surface          | `#182028`                    |
| Border           | `#2a3542`                    |
| Text, muted text | `#e6edf3`, `#8b98a5`         |
| Accent           | `#3ddc97`                    |
| Warning, error   | `#ffb454`, `#ff6b6b`         |
| Type             | system fonts, 15px base      |
| Spacing, corners | multiples of 4px; 6px radius |

## Technology

- Node.js 22.18 or newer, ES modules, TypeScript in `strict` mode. Node runs the `.ts` files
  directly, so the sources use erasable syntax only and imports carry the `.ts` extension.
  `npm run build` compiles to `build/` for publishing.
- Runtime packages: `puppeteer-core`, `@puppeteer/browsers`, `playwright-core`, `ws`, `graphql`,
  `ajv`, `fflate`, `file-type`, `turndown`, `@mozilla/readability`, `linkedom` and
  `@anthropic-ai/sdk`; `lighthouse` is optional.
- Tests use `node:test` with real browsers and a local fixture website. ESLint and Prettier keep the
  style.
