# Contributing to Tabdock

Thanks for taking the time to help. This page says how to set the project up, what a change has to
satisfy and how to send it.

## Set up

You need Node.js 22.18 or newer and one Chromium-family browser.

```sh
git clone https://github.com/thienthan14815/tabdock.git
cd tabdock
npm ci
npx playwright-core install chromium   # skip if Chrome, Edge or Chromium is already installed
npm start
```

The sources run directly under Node (type stripping), so there is no build step while developing.
If other projects on the machine use Playwright, run the install with `PLAYWRIGHT_SKIP_BROWSER_GC=1`
so it does not remove their browser builds from the shared cache.

## Checks

| Command               | What it does                                                                |
| --------------------- | --------------------------------------------------------------------------- |
| `npm run check`       | Type check, ESLint and Prettier. Must be clean, without warnings.           |
| `npm test`            | Every integration test, against a real browser and a local fixture website. |
| `npm run test:core`   | The tests of the server core only. Quicker while working on `src/core`.     |
| `npm run docs:compat` | Regenerates `docs/COMPATIBILITY.md` from the routes the server registers.   |

A single file runs with `node --test test/rest/pdf-screenshot.test.ts`. The tests never call the public
internet. On a machine where the browser's own sandbox is not available (most CI runners and
containers), set `TABDOCK_TEST_LAUNCH_ARGS='["--no-sandbox"]'`.

## What a change has to satisfy

- **Refuse instead of ignoring.** A parameter the server does not support is answered with `400` or
  `501` and a reason. Nothing is dropped silently.
- **Be honest about status.** Every route declares `stable`, `partial` or `unsupported`. A `stable`
  route has at least one integration test through real HTTP or WebSocket with a real browser, and one
  for its main error path. Anything not verified that way is `partial` and says what is missing.
- **Clean up.** Every browser, temporary folder, socket and timer has exactly one owner that closes
  it. The test suite checks that no browser process or temporary folder is left behind.
- **Keep the security rules** of [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md#security-rules). In
  particular, code from a request never runs in the server process.
- **Update the documentation in the same change** when behaviour changes, and run
  `npm run docs:compat` when a route is added or its status changes.

## Code style

- Files are `kebab-case.ts`; classes and types `PascalCase`; functions and variables `camelCase`;
  module constants `UPPER_SNAKE_CASE`. Route ids look like `rest.screenshot`.
- Relative imports carry the `.ts` extension, type imports use `import type`, and built-in modules
  use the `node:` prefix. No default exports unless a library requires one.
- No `any`. Data from outside is `unknown` until a schema or a guard function has checked it. No
  TypeScript `enum` or parameter properties: the sources must stay erasable syntax.
- Every wait has a time limit and an `AbortSignal`. Every resource that is opened is closed in a
  `finally` block.
- Comments explain why, not what. Error messages, logs and API descriptions are written in English.
- New dependencies need a reason: a licence compatible with Apache-2.0, active maintenance, and no
  short equivalent in the standard library.

## Sending a change

1. Open an issue first for anything larger than a fix, so the approach can be agreed before you
   write it.
2. Branch from `main` and keep one topic per pull request.
3. Use [Conventional Commits](https://www.conventionalcommits.org/) for commit subjects and the pull
   request title: `feat:`, `fix:`, `docs:`, `test:`, `refactor:`, `chore:`.
4. Say in the pull request what changed, how you verified it and what you could not verify.
5. Never commit secrets, `node_modules`, `build` or the data of a local run.

By contributing you agree that your work is licensed under the [Apache License 2.0](LICENSE).

## Clean-room rule

Tabdock is written from scratch. It accepts request paths, parameter names and protocol command
names that existing clients already use, and nothing more. Do not copy source code, documentation
text, user-interface design or branding from another product into a contribution.
