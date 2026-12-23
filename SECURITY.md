# Security policy

## Supported versions

Tabdock is at an early stage. Security fixes are made on `main` and included in the next release;
older releases are not patched.

## Reporting a vulnerability

Please do not open a public issue for a security problem.

Use GitHub's private reporting form instead: on the repository page open **Security → Report a
vulnerability**. Include the version or commit, the configuration that matters (environment
variables with secrets removed), the request or steps that show the problem, and what you expected
to happen.

## What counts as a vulnerability

Tabdock gives a browser to whoever holds the API token. [`docs/OPERATIONS.md`](docs/OPERATIONS.md)
describes that trust model in full; the summary below says what is by design and what is a bug.

By design, and therefore not a vulnerability:

- A client that holds the token and connects over WebSocket controls its browser completely. It can
  open any address the server can reach, read files the server's account can read and save downloads
  where that account can write.
- Code sent to `/function` can do whatever a web page plus the DevTools protocol can do inside its
  own browser.
- A server started without `TOKEN` serves everyone. It prints a warning when it starts.

A vulnerability, please report it:

- Reaching any endpoint without the token when one is configured, or learning the token from a
  response, a log line or a generated link.
- Getting past the address blocklist through the HTTP, query or web-collection endpoints while
  `DISABLE_BLOCKLIST` is off.
- Making code from a request run in the server process, or reading or writing files outside the
  configured data and download directories through an HTTP endpoint.
- Using one session's link or secret to reach another session, profile, job or live view.
- Making the server unresponsive for other clients with a single request that stays inside the
  documented limits.
- Leaking a language-model provider key to a browser process, a log or an error message.
