# Operating Tabdock

This page is for whoever runs the server. It says what the server protects, what it does not, and
which settings matter once other people can reach it.

## What a client can do

A browser is a general-purpose program. Treat every client that holds the API token as someone who
can make this machine fetch any address it can reach and run any JavaScript inside a browser.

A client connected over WebSocket goes further: it drives a browser that runs under the server's
operating-system account, and the browser's own protocol lets it read files that account can read
(file inputs, `file:` pages) and save downloads into any folder that account can write. No filter
in front of the protocol can take that away without breaking ordinary clients. So give the token
only to people you would let run a browser on this machine, and run the server where that is
acceptable: in the container image, or under a dedicated account with no access to anything else.

| Path into the server                                                                                                                                                                                      | What limits it                                                                                                                                                                                                |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| WebSocket connections (`/chromium`, `/chrome`, `/…/playwright`, `/session/connect/…`)                                                                                                                     | The token, the concurrency limit and the session time limit. **Navigation is not filtered**: the client speaks the browser's own protocol and can open any URL, including addresses on your internal network. |
| HTTP endpoints that take a URL (`/content`, `/pdf`, `/screenshot`, `/scrape`, `/export`, `/download`, `/performance`, `/unblock`, `/map`, `/smart-scrape`, `/crawl`, `/batch-scrape`, the query language) | All of the above, plus the address blocklist described below, applied to the page and to every request the page makes.                                                                                        |
| `/function`                                                                                                                                                                                               | The submitted code runs inside a browser page, never in the server process. It can still do whatever a web page plus the DevTools protocol can do in its own browser.                                         |

## The address blocklist

Unless `DISABLE_BLOCKLIST=true`, the HTTP and query endpoints refuse:

- loopback, private (RFC 1918), link-local (including `169.254.169.254`, the cloud metadata
  address), carrier-grade NAT, multicast and reserved ranges, for IPv4 and IPv6, including IPv4
  addresses written inside IPv6 ones;
- host names that resolve to any of those, checked at request time;
- `localhost`, and names ending in `.localhost`, `.local` or `.internal`;
- every scheme except `http:`, `https:`, `data:`, `blob:` and `about:` (`file:` needs
  `ALLOW_FILE_PROTOCOL=true`).

Inside the HTTP and query endpoints the blocklist is enforced for the whole browser, not only for
the page a request opened: a window that a page opens by itself, a worker or a frame is checked
before its first request leaves the browser.

Four limits are worth knowing:

1. The check and the browser's own connection are separate DNS lookups. A hostile DNS server that
   answers differently each time can, in principle, slip between them.
2. The blocklist does not apply to WebSocket clients, as the table above says.
3. The browser does not offer the WebSocket connections a page opens for inspection. A page loaded
   through these endpoints cannot fetch pages, scripts or data from an internal address, but its
   script can still open a WebSocket to one.
4. When a query runs in a browser that a WebSocket client used before (a stored session or a
   kept-alive browser), a shared worker that client had already started keeps the network access
   it started with.

If the server must never reach an internal system, enforce that in the network as well: a container
network without a route to it, or an egress firewall. That closes all four.

## Checklist before exposing a server

- Set `TOKEN` (or `TOKEN_FILE`) to a long random value. The server prints a warning at start-up
  when there is none, and then serves everyone.
- Put it behind TLS. The server speaks plain HTTP; terminate HTTPS in a reverse proxy and set
  `EXTERNAL=https://your.host` so generated links use the public address. The proxy must forward
  WebSocket upgrades and should allow long-lived connections.
- Prefer the `Authorization: Bearer` header. A token in the query string ends up in proxy logs.
  The server's own logs mask it.
- Keep `CORS` off unless a browser application on another origin really needs to call the server.
- Leave `ALLOW_FILE_PROTOCOL` off. With it on, the HTTP and query endpoints accept `file:` URLs and
  can return any file the server's account can read.
- Size `CONCURRENT` to the machine: budget roughly one CPU core and 1 GB of memory for every two
  or three simultaneous browsers, and give the container `--shm-size=1g` or more.
- Turn on `HEALTH=true` with `MAX_CPU_PERCENT` / `MAX_MEMORY_PERCENT` below 100 to shed load
  (`503`) instead of grinding to a halt.
- Mount `DATA_DIR` on a volume if sessions, profiles or crawl results must survive a restart. It
  holds cookies and other credentials: protect it like a password store.

## The language model

The `json` and `summary` output formats of the web-collection endpoints hand a page's text to a
language model. Nothing else in the server uses one, and it is off until you configure it.

- Set `LLM_API_KEY` to an Anthropic API key. Alternatively set `LLM_PROVIDER=anthropic` without a
  key, and the provider's SDK looks for credentials in its own environment variables.
- `LLM_MODEL` chooses the model (default `claude-opus-5-5`). `LLM_BASE_URL` points the SDK at a
  gateway instead of the provider's own address.
- Each page that asks for one of the two formats is one request to the provider, billed to the
  account behind the key. What is sent: the page's text, its address, and the caller's instruction
  or JSON schema. Do not enable it on a server that collects pages you may not share with the
  provider.
- The page text is passed as data, the model is given no tools, and a `json` answer is checked
  against the caller's schema before it is returned. It is still text derived from a page somebody
  else wrote: treat it like the page itself.
- `LLM_REFUSAL_FALLBACK` is on by default: when the model declines a request, the provider may
  answer it with a substitute model instead of failing. Set it to `false` to always get the
  configured model or an error.
- The key is never passed to browser processes and never appears in logs or error messages.
- Without a provider, a request for either format is answered `400` with the reason.

## The browser sandbox

On a workstation the browser runs with its own sandbox. The container image starts it with
`--no-sandbox`, because the default container security profile does not allow the kernel features
the sandbox needs; the container is then the only boundary between a malicious page and the host.
The image runs as an unprivileged user for that reason. To keep the sandbox inside a container,
allow user namespaces in the seccomp profile and set `DEFAULT_LAUNCH_ARGS='[]'`.

## Limits and what happens at them

| Situation                                                                                                                                    | Answer                                                                                                            |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| No free slot, queue has room                                                                                                                 | The request waits. `QUEUE_ALERT_URL` is called.                                                                   |
| No free slot, queue full                                                                                                                     | `429`. `REJECT_ALERT_URL` is called.                                                                              |
| Session reaches `TIMEOUT` (or its own shorter `?timeout=`)                                                                                   | HTTP: `408`. WebSocket: closed with code `1008`. The browser is removed. `TIMEOUT_ALERT_URL` is called.           |
| Machine over the health limits with `HEALTH=true`                                                                                            | `503`. `FAILED_HEALTH_URL` is called.                                                                             |
| Request body over `MAX_PAYLOAD_SIZE`                                                                                                         | `413`.                                                                                                            |
| A regular expression in a request (`rejectRequestPattern`, `requestInterceptors`, a `pattern` in a JSON schema) that takes too long to match | `400` naming the field. The expression is stopped after a fraction of a second, so it cannot stall other clients. |
| A launch option or body field the server does not know                                                                                       | `400` naming the field. Nothing is ignored silently.                                                              |
| A feature this project does not include                                                                                                      | `501` with the reason (see [`COMPATIBILITY.md`](COMPATIBILITY.md)).                                               |

A kept-alive browser (after a `reconnect`, or a session with a keep-alive period) does not hold a
slot while nobody is connected, but the number of idle browsers is capped at `CONCURRENT`, and the
total can never exceed twice that.

## Monitoring

- `GET /active` answers `204` without a token: use it for liveness probes.
- `GET /pressure` reports running and queued sessions, CPU and memory, and whether the server is
  currently accepting work.
- `GET /metrics` returns five-minute buckets for the last seven days; `GET /metrics/total` the sum.
  Set `METRICS_JSON_PATH` to keep them across restarts.
- `GET /sessions` lists running browsers; `GET /kill/<id>` (or `/kill/all`) stops them.
- Alert URLs are called with a bodiless `GET`, at most once a second each.

## Shutting down

On `SIGTERM` or `SIGINT` the server stops accepting connections, ends running sessions, closes every
browser it started, removes their temporary profiles and writes the metrics file. Give it ten
seconds or so before a hard kill. If the process is killed outright, temporary profile folders can
remain under `<DATA_DIR>/tmp`; they are safe to delete while the server is stopped.

## Things this project does not do

- It does not solve CAPTCHAs and has no fingerprint-randomising or bot-detection bypass. `stealth`
  only removes the automation flag and the "Headless" marker from the user agent.
- It has no built-in proxy network. Bring your own with `externalProxyServer`.
- It does not record session replays, host site-specific scrapers, or run an AI agent.
- It is a single process. To scale out, run several behind a load balancer with sticky routing for
  `/session/…`, `/reconnect/…`, `/live/…` and `/devtools/…` paths, which refer to a browser on one
  particular instance.
