# Tabdock user guide

Tabdock is a "browser on demand" server. You send it an HTTP request or open a WebSocket connection,
it starts a headless Chromium, does the job you asked for (a screenshot, a PDF, the rendered HTML,
your own code, collected page content) and closes the browser again.

The guide has **20 numbered steps**. Every step has one figure with the same number: Figure 7 belongs
to Step 7. Work through them in order; later steps reuse the variables declared in Step 4.

Before you start:

- The guide was written and run on 23 December 2026 on Windows 10 with Windows PowerShell 5.1 and
  Node.js 24.15. The commands are plain HTTP requests, so `curl` on macOS or Linux works the same way;
  the [README](../../README.md#use-it) shows the `curl` form.
- Terminal figures are rendered from the exact commands of this guide and the output they really
  produced on that machine. Web page figures are real screenshots, taken by Tabdock's own browser;
  the address bar above them and the red numbered callouts are drawn on. The token and session
  secrets are replaced by `…`.
- Timings, file sizes and counters will differ on your machine.
- The examples use `https://example.com/`, a page reserved for documentation.

## Part 1 — Start the server

### Step 1 — Open PowerShell in the project folder

If you have not installed the project yet, do that once:

```sh
git clone https://github.com/thienthan14815/tabdock.git
cd tabdock
npm ci
npx playwright-core install chromium   # skip if Chrome, Edge or Chromium is already installed
```

Then open Windows PowerShell in that folder and check the Node.js version. Tabdock needs 22.18 or
newer.

```powershell
node -v
```

![Figure 1 — Open PowerShell in the project folder](step-01.png)

### Step 2 — Create a token (once)

The token is the server's password. Without one, anyone who can reach the server's port can drive a
browser on your machine. The commands below create a random token and store it in
`.tabdock-data\token`; an existing file is left alone.

```powershell
New-Item -ItemType Directory -Force .tabdock-data | Out-Null
if (-not (Test-Path .tabdock-data\token)) {
  node -e "require('fs').writeFileSync('.tabdock-data/token', require('crypto').randomBytes(24).toString('base64url'))"
}
"Token length: $((Get-Content .tabdock-data\token -Raw).Trim().Length) characters"
```

Do not send the contents of this file to anyone and do not commit it (the `.tabdock-data` folder is
already listed in `.gitignore`).

![Figure 2 — Create a token](step-02.png)

### Step 3 — Start the server

The `$env:` lines configure this run; the last line starts the server.

```powershell
$env:HOST = '127.0.0.1'
$env:PORT = '3000'
$env:TIMEOUT = '120000'
$env:TOKEN_FILE = "$PWD\.tabdock-data\token"
$env:DATA_DIR = "$PWD\.tabdock-data"
$env:DOWNLOAD_DIR = "$PWD\.tabdock-data\downloads"
node src\index.ts
```

| Variable                   | Meaning                                                                                      |
| -------------------------- | -------------------------------------------------------------------------------------------- |
| `HOST`                     | `127.0.0.1` means only this machine can connect. The default is `0.0.0.0` (every interface). |
| `PORT`                     | The listening port.                                                                          |
| `TIMEOUT`                  | The longest one request or connection may last, in milliseconds. The default is 30 seconds.  |
| `TOKEN_FILE`               | The file that holds the token from Step 2.                                                   |
| `DATA_DIR`, `DOWNLOAD_DIR` | Where sessions, collection jobs and downloads are kept. The default is the temp directory.   |

The server is ready when it prints `Listening on http://127.0.0.1:3000`. **Leave this window open**;
closing it stops the server.

![Figure 3 — Start the server](step-03.png)

### Step 4 — Open a second PowerShell window and declare the shared variables

Open another PowerShell window in the same folder. Every command from here on goes into this window.
The variables `$token`, `$headers`, `$base` and `$out` are used by the later steps; if you close the
window, run this block again.

```powershell
$ProgressPreference = 'SilentlyContinue'
$token = (Get-Content .tabdock-data\token -Raw).Trim()
$headers = @{ Authorization = "Bearer $token" }
$base = 'http://127.0.0.1:3000'
$out = "$PWD\.tabdock-data\examples"
New-Item -ItemType Directory -Force $out | Out-Null
(Invoke-WebRequest "$base/active" -UseBasicParsing).StatusCode
```

The last line asks the server whether it is alive. `204` means it is running. `/active` needs no
token; the commands of the following steps all send it with `-Headers $headers`.

![Figure 4 — Declare the shared variables and check the server](step-04.png)

### Step 5 — See whether the server is idle or busy

```powershell
(Invoke-RestMethod "$base/pressure" -Headers $headers).pressure
```

`running` is the number of jobs in progress, `queued` the number waiting, `maxConcurrent` how many
may run at once. `isAvailable` is `True` while the server accepts new work.

![Figure 5 — See whether the server is idle or busy](step-05.png)

## Part 2 — The API reference page

### Step 6 — Open the server's own reference page

The server generates a page that lists every address it serves. This command opens it in your default
browser.

```powershell
Start-Process "$base/docs?token=$token"
```

On the page (Figure 6):

1. **Filter routes** narrows the list by path, name or group.
2. **Status** chooses which routes are shown: `stable`, `partial` (works, with documented gaps) and
   `not provided` (recognised, but outside this project's scope).
3. The route list, grouped by area. Each row shows the method, the path, a short summary and the
   status.

![Figure 6 — The server's reference page](step-06.png)

### Step 7 — Find a route and read its request body

1. Type `screenshot` into **Filter routes**. Only matching rows remain.
2. Click the `POST /screenshot` row to open it.
3. Read the notes and the **Request body (JSON Schema)** block: these are the fields you may send. A
   field that is not in the list is refused with status 400 and named in the answer.

![Figure 7 — Filter the list and open a route](step-07.png)

## Part 3 — Call the server over HTTP

Every command in this part is one `POST` request with a JSON body. The server starts a browser, does
the work, answers and closes the browser.

### Step 8 — Take a screenshot of a page

```powershell
$body = '{"url":"https://example.com/","options":{"type":"png","fullPage":true}}'
Invoke-WebRequest "$base/screenshot" -Method Post -Headers $headers -ContentType 'application/json' -Body $body -OutFile "$out\example.png" -UseBasicParsing
Get-Item "$out\example.png" | Select-Object Name, Length
```

The picture is saved as `.tabdock-data\examples\example.png`. `fullPage` set to `true` captures the
whole page instead of the visible part. The lower half of Figure 8 is the file that came back.

![Figure 8 — Take a screenshot of a page](step-08.png)

### Step 9 — Save a page as a PDF

```powershell
$body = '{"url":"https://example.com/","options":{"format":"A4","printBackground":true}}'
Invoke-WebRequest "$base/pdf" -Method Post -Headers $headers -ContentType 'application/json' -Body $body -OutFile "$out\example.pdf" -UseBasicParsing
Get-Item "$out\example.pdf" | Select-Object Name, Length
```

Open `.tabdock-data\examples\example.pdf` with any PDF reader to see the result.

![Figure 9 — Save a page as a PDF](step-09.png)

### Step 10 — Get the HTML of a page after its JavaScript has run

Unlike downloading the page source, the server opens the page in a browser, lets it finish and only
then returns the HTML.

```powershell
$html = Invoke-RestMethod "$base/content" -Method Post -Headers $headers -ContentType 'application/json' -Body '{"url":"https://example.com/"}'
"Length: $($html.Length) characters"
$html.Substring(0, 180)
```

![Figure 10 — Get the HTML of a page](step-10.png)

### Step 11 — Extract content by CSS selector

Send a list of CSS selectors in `elements`; the server returns the text, HTML, position and
attributes of every matching element.

```powershell
$body = '{"url":"https://example.com/","elements":[{"selector":"p"},{"selector":"a"}]}'
$r = Invoke-RestMethod "$base/scrape" -Method Post -Headers $headers -ContentType 'application/json' -Body $body
$r.data | ForEach-Object { "$($_.selector): $($_.results.Count) element(s)" }
$r.data[1].results | Select-Object text, width, height | Format-List
$r.data[1].results[0].attributes | Format-List
```

Note: when a selector matches nothing, the server waits for the element to appear and returns an
empty list only when that wait runs out. With the selector `h1` (the example page has no such
element) the request took more than 30 seconds on the test machine.

![Figure 11 — Extract content by CSS selector](step-11.png)

### Step 12 — Run your own code in the browser

When the ready-made routes are not enough, send a JavaScript module. Its `export default` function
receives `page` (an open page, driven the Puppeteer way) and `context` (the data you send along). The
code runs inside a browser page, never in the server process.

```powershell
$code = @'
export default async ({ page, context }) => {
  await page.goto(context.url);
  return {
    data: { title: await page.title(), links: await page.$$eval('a', (list) => list.length) },
    type: 'application/json',
  };
};
'@
$body = @{ code = $code; context = @{ url = 'https://example.com/' } } | ConvertTo-Json
Invoke-RestMethod "$base/function" -Method Post -Headers $headers -ContentType 'application/json' -Body $body | ConvertTo-Json
```

![Figure 12 — Run your own code in the browser](step-12.png)

## Part 4 — Drive a browser with a library

Instead of single requests, your program can connect straight to a browser on the server and drive it
step by step. The example scripts are in the [`examples`](../../examples) folder; they read the token
from `.tabdock-data\token`.

Unlike Part 3, a connection of this kind is **not** address-filtered: your program can open addresses
on the internal network too.

### Step 13 — Connect with Puppeteer

The address is `ws://127.0.0.1:3000/chromium?token=<token>`.

```powershell
node examples\puppeteer.mjs
```

The core of the example:

```js
const browser = await puppeteer.connect({ browserWSEndpoint: `ws://127.0.0.1:3000/chromium?token=${token}` });
const page = await browser.newPage();
await page.goto('https://example.com/');
console.log('Page title:', await page.title());
await browser.close();
```

![Figure 13 — Connect with Puppeteer](step-13.png)

### Step 14 — Connect with Playwright

The address is `ws://127.0.0.1:3000/chromium/playwright?token=<token>`. The `playwright-core` package
on your side must be the same version as the one the server uses (the one in the project's
`node_modules`).

```powershell
node examples\playwright.mjs
```

The core of the example:

```js
const browser = await chromium.connect(`ws://127.0.0.1:3000/chromium/playwright?token=${token}`);
const page = await browser.newPage();
await page.goto('https://example.com/');
console.log('Page title:', await page.title());
await browser.close();
```

![Figure 14 — Connect with Playwright](step-14.png)

## Part 5 — The query language

### Step 15 — Send a whole flow in one request

`/chromium/bql` takes a GraphQL document. The fields of a `mutation` run one after another, in the
order written, on the same page. The example opens a page, reads its title and then reads the text of
the first link; `link:` is a name you choose for that result.

```powershell
$query = 'mutation { goto(url: "https://example.com/", waitUntil: load) { status } title { title } link: text(selector: "a") { text } }'
$r = Invoke-RestMethod "$base/chromium/bql" -Method Post -Headers $headers -ContentType 'application/json' -Body (@{ query = $query } | ConvertTo-Json)
$r.data | ConvertTo-Json
```

To list every operation the server understands, ask the same address (this request starts no
browser):

```powershell
$query = '{ __schema { mutationType { fields { name } } } }'
$r = Invoke-RestMethod "$base/chromium/bql" -Method Post -Headers $headers -ContentType 'application/json' -Body (@{ query = $query } | ConvertTo-Json)
$r.data.__schema.mutationType.fields.name -join ', '
```

![Figure 15 — Send a whole flow in one request](step-15.png)

## Part 6 — Collect web content

### Step 16 — Get a page as Markdown

`/smart-scrape` first tries a plain HTTP download and starts a browser only when that is not enough.
The `strategy` field of the answer says which one was used. The example page currently introduces
itself in several languages, so the result begins with a line of Chinese.

```powershell
$body = '{"url":"https://example.com/","formats":["markdown","links"]}'
$r = Invoke-RestMethod "$base/smart-scrape" -Method Post -Headers $headers -ContentType 'application/json' -Body $body
"ok=$($r.ok)  strategy=$($r.strategy)  statusCode=$($r.statusCode)"
$r.links | ConvertTo-Json -Compress
$r.markdown.Substring(0, 200)
```

The same group has `/map` (list the addresses of a website), `/crawl` and `/batch-scrape` (collect
many pages as a background job) and `/search`. The `json` and `summary` formats need a language model
that the operator has configured; without one the server answers 400.

![Figure 16 — Get a page as Markdown](step-16.png)

## Part 7 — Stored sessions and live view

### Step 17 — Create and delete a stored session

Normally every request gets a new, empty browser. A stored session keeps cookies and sign-in data
between connections for the time given in `ttl` (milliseconds).

```powershell
$s = Invoke-RestMethod "$base/session" -Method Post -Headers $headers -ContentType 'application/json' -Body '{"ttl":600000}'
$s | Get-Member -MemberType NoteProperty | ForEach-Object Name
(Invoke-RestMethod $s.stop -Method Delete).message
```

The answer holds addresses that belong to this session only: `connect` (attach with Puppeteer as in
Step 13), `browserQL` (send queries as in Step 15) and `stop` (delete the session). Each of them
carries the session's own secret instead of the server token; whoever has the address can use the
session, so keep it private. The last command deletes the session again.

![Figure 17 — Create and delete a stored session](step-17.png)

### Step 18 — Let a person watch and control a running page

Some steps need a person, for example signing in or typing a confirmation code. The program asks the
server for a live-view link and hands it to whoever has to act.

```powershell
node examples\live-view.mjs 60
```

The program prints a link and keeps the page open for 60 seconds. Open the link in your own browser.
On the page that appears (Figure 18):

1. The status line: `Live` means you are watching the page as it is now, `Interactive` means you may
   control it.
2. The middle area is the live picture of the page on the server. Clicks and key presses there act on
   the real page.

The command the program sends to get the link:

```js
const session = await page.createCDPSession();
const { liveURL } = await session.send('Tabdock.liveURL', { timeout: 60000 });
```

The link works only for the time that was asked for and contains its own secret; do not post it in
public.

![Figure 18 — Watch and control a running page](step-18.png)

## Part 8 — Monitor and stop

### Step 19 — See the counters, the configuration and the running browsers

```powershell
Invoke-RestMethod "$base/metrics/total" -Headers $headers | Select-Object successful, error, timedout, rejected | Format-List
Invoke-RestMethod "$base/config" -Headers $headers | Select-Object host, port, concurrent, queued, timeout, token | Format-List
$list = Invoke-RestMethod "$base/sessions" -Headers $headers
"Browsers running: $($list.Count)"
```

`/metrics/total` counts jobs since the server started: `successful`, `error`, `timedout` and
`rejected` (turned away because the queue was full). `/config` shows the effective configuration; the
token is always hidden. `/sessions` lists the running browsers; when there are some, look at them
with `$list | Select-Object id, browser, routePath, timeAliveMs`. To close every browser without
stopping the server, call `Invoke-RestMethod "$base/kill/all" -Headers $headers`.

![Figure 19 — See the counters, the configuration and the running browsers](step-19.png)

### Step 20 — Stop the server

Go back to the first PowerShell window (the one from Step 3) and press **Ctrl+C**. The server closes
the browsers that are still open, removes their temporary folders and exits. Next time, repeat Step 3
and Step 4; the token and the data in `.tabdock-data` are still there.

![Figure 20 — Stop the server](step-20.png)

## Common errors

| What you see                                                             | Cause                                                                                                                                                         | What to do                                                                  |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `401` with `Missing or invalid API token.`                               | The token is missing or wrong.                                                                                                                                | Run the block of Step 4 again and remember `-Headers $headers`.             |
| `403` with `Private, loopback and link-local addresses are blocked.`     | The routes of Parts 3, 5 and 6 may not open addresses on the internal network. In Step 15 the sentence arrives in the `errors` field instead of a 403 status. | Use a public address, or connect with a library as in Part 4.               |
| `408` with `The request took longer than the allowed time.`              | The job ran longer than `TIMEOUT`.                                                                                                                            | Raise `$env:TIMEOUT` in Step 3 and restart the server.                      |
| `400` with `body has an unknown property "…"`                            | The request body has a field the server does not know.                                                                                                        | Look up the fields on the reference page (Step 7).                          |
| `429` with `Too many requests are being processed; the queue is full.`   | The queue is full.                                                                                                                                            | Wait and try again, or raise `$env:CONCURRENT` and `$env:QUEUED` in Step 3. |
| Step 3 prints `listen EADDRINUSE: address already in use 127.0.0.1:3000` | Another program uses port 3000, usually an older Tabdock server.                                                                                              | Stop that program, or change `$env:PORT` in Step 3 and `$base` in Step 4.   |
| A later step complains that `$base`, `$headers` or `$out` is empty       | You are in a new PowerShell window.                                                                                                                           | Run the block of Step 4 again.                                              |

## Read more

- The server's own reference page (Step 6) always matches the version that is running.
- The [README](../../README.md) lists every configuration variable.
- [`OPERATIONS.md`](../OPERATIONS.md) covers what to do before other machines may reach the server.
- [`COMPATIBILITY.md`](../COMPATIBILITY.md) lists every route with its status.
