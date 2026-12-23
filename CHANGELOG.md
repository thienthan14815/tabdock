# Changelog

All notable changes to this project are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-12-23

First public version.

### Added

- WebSocket endpoints for DevTools-protocol clients (`/`, `/chromium`, `/chrome`, `/edge`, the
  `stealth` variants) and for Playwright's own protocol (Chromium, Chrome, Edge, Firefox, WebKit).
- Attaching to a running browser or page, and reconnecting to a browser that was kept alive.
- HTTP endpoints: `/content`, `/pdf`, `/screenshot`, `/scrape`, `/function`, `/download`, `/export`,
  `/performance` and `/unblock`.
- A GraphQL query language for browser flows at `/chromium/bql`, with exported values, conditions
  and selectors that reach into frames and open shadow roots.
- Web collection: `/map`, `/smart-scrape`, `/crawl`, `/batch-scrape` and `/search`, with optional
  `json` and `summary` formats backed by a language model the operator configures.
- Long-lived sessions with their own data directory, saved sign-in profiles, live view with viewer
  input, recording, file upload and download events.
- Token authentication, a concurrency limit with a queue, session time limits, health-based load
  shedding, metrics, alert webhooks and CORS.
- An address blocklist for every endpoint where the server chooses what the browser opens.
- A generated API reference at `/docs`, an OpenAPI document at `/openapi.json` and a generated
  compatibility table.
- A container image definition and an operations guide.
