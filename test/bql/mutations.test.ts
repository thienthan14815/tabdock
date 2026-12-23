import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { defaultLaunchOptions } from '../../src/browsers/launch-options.ts';
import type { ManagedBrowser } from '../../src/browsers/manager.ts';
import type { LiveService, PublicBase } from '../../src/core/services.ts';
import { BadRequest } from '../../src/errors.ts';
import { CONDITION_STEPS, IMPLEMENTED_STEPS, mutationSteps, querySteps } from '../../src/bql/resolvers/index.ts';
import { UNSUPPORTED_STEPS } from '../../src/bql/resolvers/unsupported.ts';
import { mutationType, queryType, schema } from '../../src/bql/schema/index.ts';
import { startFixtureSite, type FixtureSite } from '../helpers/fixture-site.ts';
import { startTestServer, waitFor, type TestServer } from '../helpers/server.ts';
import { assertNoErrors, at, errorAt, list, post, run, text } from './support.ts';

/** Every mutation of the interface this module speaks. The schema has to offer exactly these. */
const MUTATIONS = [
  'addScriptTag',
  'addStyleTag',
  'authenticate',
  'back',
  'checkbox',
  'click',
  'closeLiveURL',
  'content',
  'cookies',
  'emulateMediaType',
  'evaluate',
  'findSecrets',
  'forward',
  'fulfill',
  'goto',
  'hover',
  'html',
  'if',
  'ifnot',
  'javaScriptEnabled',
  'liveURL',
  'loadSecret',
  'mapSelector',
  'markdown',
  'pdf',
  'preferences',
  'proxy',
  'querySelector',
  'querySelectorAll',
  'reconnect',
  'reject',
  'reload',
  'request',
  'response',
  'saveSecret',
  'screenshot',
  'scroll',
  'select',
  'setExtraHTTPHeaders',
  'signInStatus',
  'solve',
  'solveImageCaptcha',
  'stopSessionRecording',
  'switchToWindow',
  'text',
  'title',
  'type',
  'updateSecret',
  'url',
  'userAgent',
  'verify',
  'viewport',
  'waitForEvent',
  'waitForFunction',
  'waitForNavigation',
  'waitForNetworkIdle',
  'waitForRequest',
  'waitForResponse',
  'waitForSelector',
  'waitForTimeout',
  'watchEvent',
  'windows',
];

function number(root: unknown, ...keys: Array<string | number>): number {
  const value = at(root, ...keys);
  assert.equal(typeof value, 'number', `expected a number at ${keys.join('.')}, got ${JSON.stringify(value)}`);
  return value as number;
}

/** Results handed over in-process are compared by content, the way a client would see them as JSON. */
function plain(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value));
}

function bytes(root: unknown, ...keys: Array<string | number>): Buffer {
  return Buffer.from(text(root, ...keys), 'base64');
}

/** Below the 120 seconds after which the test's own request gives up, so the server answers first. */
const COLD_START_LIMIT_MS = 100_000;

describe('query language mutations', () => {
  let server: TestServer;
  let site: FixtureSite;

  before(async () => {
    site = await startFixtureSite();
    server = await startTestServer();
  });

  after(async () => {
    await server.close();
    await site.close();
  });

  const base = (): PublicBase => ({ http: server.http, ws: server.ws });

  test('the schema offers every mutation and query, and each one has a resolver', () => {
    assert.deepEqual(Object.keys(mutationType.getFields()).sort(), [...MUTATIONS].sort());
    assert.deepEqual(Object.keys(queryType.getFields()).sort(), ['browser', 'capabilities', 'version']);
    assert.deepEqual(Object.keys(schema.getSubscriptionType()?.getFields() ?? {}).sort(), [
      'console',
      'liveComplete',
      'request',
      'response',
    ]);
    for (const name of MUTATIONS) {
      assert.ok(name in mutationSteps || CONDITION_STEPS.includes(name), `${name} has no resolver`);
    }
    for (const name of Object.keys(queryType.getFields())) assert.ok(name in querySteps, name);
    // What is listed as carried out here and what fails by design must not overlap or leave a gap.
    const unsupported = Object.keys(UNSUPPORTED_STEPS);
    assert.deepEqual([...IMPLEMENTED_STEPS, ...unsupported].sort(), [...MUTATIONS].sort());
  });

  test('goto reports the response and honours every waitUntil value', async () => {
    const reply = await run(
      server,
      `mutation ($home: String!, $page: String!, $slow: String!, $missing: String!, $redirect: String!) {
        home: goto(url: $home) { status url text ip port time }
        commit: goto(url: $slow, waitUntil: commit) { status url time }
        dom: goto(url: $page, waitUntil: domContentLoaded) { status }
        idle: goto(url: $home, waitUntil: networkIdle) { status }
        almost: goto(url: $page, waitUntil: networkAlmostIdle) { status }
        paint: goto(url: $home, waitUntil: firstContentfulPaint) { status }
        meaningful: goto(url: $page, waitUntil: firstMeaningfulPaint) { status }
        interactive: goto(url: $home, waitUntil: interactiveTime) { status }
        all: goto(url: $page, waitUntilAll: [domContentLoaded, load, networkAlmostIdle]) { status }
        missing: goto(url: $missing) { status text }
        redirected: goto(url: $redirect, referer: "http://referrer.example/landing", referrerPolicy: "unsafeUrl") { status url }
        badPolicy: goto(url: $home, referrerPolicy: "whenever") { status }
        tooSlow: goto(url: $slow, timeout: 100) { status }
      }`,
      {
        variables: {
          home: site.url('/'),
          page: site.url('/page/1'),
          slow: site.url('/slow?ms=600'),
          missing: site.url('/status/404'),
          redirect: site.url('/redirect?to=/plain'),
        },
      },
    );
    assert.equal(at(reply.data, 'home', 'status'), 200);
    assert.equal(at(reply.data, 'home', 'url'), site.url('/'));
    assert.equal(at(reply.data, 'home', 'text'), 'OK');
    assert.equal(at(reply.data, 'home', 'ip'), '127.0.0.1');
    assert.equal(at(reply.data, 'home', 'port'), site.port);
    assert.ok(number(reply.data, 'home', 'time') >= 0);
    assert.equal(at(reply.data, 'commit', 'status'), 200);
    for (const name of ['dom', 'idle', 'almost', 'paint', 'meaningful', 'interactive', 'all']) {
      assert.equal(at(reply.data, name, 'status'), 200, name);
    }
    assert.equal(at(reply.data, 'missing', 'status'), 404);
    assert.deepEqual(at(reply.data, 'redirected'), { status: 200, url: site.url('/plain') });
    assert.equal(at(reply.data, 'tooSlow'), null);
    assert.match(errorAt(reply, 'tooSlow').message, /timeout/i);
    assert.match(errorAt(reply, 'badPolicy').message, /referrerPolicy/);
    assert.equal(reply.errors.length, 2);
    const redirected = site.requests.find((request) => request.path === '/redirect');
    assert.equal(redirected?.headers.referer, 'http://referrer.example/landing');
  });

  test('back, forward, reload, content and waitForNavigation move through documents', async () => {
    const reply = await run(
      server,
      `mutation ($one: String!, $two: String!) {
        first: goto(url: $one) { status }
        second: goto(url: $two) { status }
        back { url status }
        afterBack: title { title }
        forward(waitUntil: domContentLoaded) { url }
        afterForward: title { title }
        reload(waitUntil: networkIdle) { status url }
        later: evaluate(content: "setTimeout(() => { location.href = '/page/3' }, 150)") { value }
        waitForNavigation(timeout: 10000) { status url }
        arrived: title { title }
        noNavigation: waitForNavigation(timeout: 200) { status }
        content(html: "<title>Written</title><h1 id='w'>Set by content</h1>", waitUntil: domContentLoaded) { url status time }
        written: text(selector: "#w") { text }
        quiet: content(html: "<p id='q'>quiet</p>", waitUntilAll: [load, networkIdle]) { status }
        writtenAgain: text(selector: "#q") { text }
      }`,
      { variables: { one: site.url('/page/1'), two: site.url('/page/2') } },
    );
    assert.equal(at(reply.data, 'back', 'url'), site.url('/page/1'));
    assert.equal(at(reply.data, 'afterBack', 'title'), 'Page 1');
    assert.equal(at(reply.data, 'forward', 'url'), site.url('/page/2'));
    assert.equal(at(reply.data, 'afterForward', 'title'), 'Page 2');
    assert.deepEqual(at(reply.data, 'reload'), { status: 200, url: site.url('/page/2') });
    assert.deepEqual(at(reply.data, 'waitForNavigation'), { status: 200, url: site.url('/page/3') });
    assert.equal(at(reply.data, 'arrived', 'title'), 'Page 3');
    assert.equal(at(reply.data, 'noNavigation'), null);
    assert.equal(at(reply.data, 'content', 'status'), null);
    assert.equal(at(reply.data, 'written', 'text'), 'Set by content');
    assert.equal(at(reply.data, 'writtenAgain', 'text'), 'quiet');
    assert.equal(reply.errors.length, 1);
    errorAt(reply, 'noNavigation');
  });

  test('the wait steps wait for selectors, functions, events, time and a quiet network', async () => {
    const reply = await run(
      server,
      `mutation ($home: String!) {
        goto(url: $home, waitUntil: domContentLoaded) { status }
        late: waitForSelector(selector: "#late", timeout: 10000) { selector time x y width height }
        shown: waitForSelector(selector: "h1", visible: true) { selector }
        fn: waitForFunction(fn: "() => window.fixtureScriptLoaded === true", timeout: 10000) { time }
        expression: waitForFunction(fn: "document.querySelector('#late') !== null", polling: 50) { time }
        mutation: waitForFunction(fn: "() => document.body !== null", pollingType: mutation) { time }
        never: waitForFunction(fn: "() => false", timeout: 200) { time }
        pause: waitForTimeout(time: 120) { time }
        idle: waitForNetworkIdle(idleTime: 100, timeout: 10000) { time }
        absent: waitForSelector(selector: "#never", timeout: 200) { time }
        hide: evaluate(content: "setTimeout(() => document.querySelector('#late').remove(), 200)") { time }
        gone: waitForSelector(selector: "#late", hidden: true, timeout: 10000) { selector x }
        stays: waitForSelector(selector: "h1", hidden: true, timeout: 200) { time }
        watchEvent(event: "fixture-ready") { time }
        fire: evaluate(content: "document.dispatchEvent(new Event('fixture-ready')) && 'fired'") { value }
        waitForEvent(event: "fixture-ready", timeout: 5000) { time }
        soon: evaluate(content: "setTimeout(() => window.dispatchEvent(new Event('fixture-later')), 150)") { time }
        later: waitForEvent(event: "fixture-later", timeout: 5000) { time }
        missed: waitForEvent(event: "never-fired", timeout: 200) { time }
      }`,
      { variables: { home: site.url('/') } },
    );
    assert.equal(at(reply.data, 'late', 'selector'), '#late');
    assert.ok(number(reply.data, 'late', 'width') > 0);
    assert.ok(number(reply.data, 'late', 'height') > 0);
    assert.equal(at(reply.data, 'shown', 'selector'), 'h1');
    for (const name of ['fn', 'expression', 'mutation', 'idle', 'waitForEvent', 'later', 'watchEvent']) {
      assert.ok(number(reply.data, name, 'time') >= 0, name);
    }
    assert.ok(number(reply.data, 'pause', 'time') >= 100);
    assert.deepEqual(at(reply.data, 'gone'), { selector: '#late', x: null });
    assert.equal(at(reply.data, 'fire', 'value'), 'fired');
    for (const name of ['never', 'absent', 'stays', 'missed']) {
      assert.equal(at(reply.data, name), null, name);
      assert.match(errorAt(reply, name).message, /200 ms/, name);
    }
    assert.equal(reply.errors.length, 4);
  });

  test('a quiet network does not wait for the request the browser makes for a site icon', async () => {
    // The icon is held back far longer than the steps are allowed to wait. A page whose own
    // requests are all answered is quiet all the same.
    site.route('/held-icon', (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end("<!doctype html><title>Held icon</title><link rel='icon' href='/slow?ms=8000'><p id='q'>first</p>");
    });
    const reply = await run(
      server,
      `mutation ($page: String!) {
        goto(url: $page) { status }
        icon: waitForRequest(url: "*/slow?ms=8000", timeout: 10000) { url }
        waitForNetworkIdle(timeout: 3000) { time }
        content(html: "<p id='q'>second</p>", waitUntilAll: [load, networkIdle], timeout: 3000) { time }
        text(selector: "#q") { text }
      }`,
      { variables: { page: site.url('/held-icon') } },
    );
    assertNoErrors(reply);
    assert.equal(at(reply.data, 'icon', 'url'), site.url('/slow?ms=8000'));
    assert.equal(at(reply.data, 'text', 'text'), 'second');
  });

  test('waitForRequest and waitForResponse see traffic since the previous step began', async () => {
    const reply = await run(
      server,
      `mutation ($home: String!) {
        goto(url: $home) { status }
        duringGoto: waitForRequest(url: "*/pixel.png", timeout: 5000) { url time }
        tooLate: waitForRequest(url: "*/pixel.png", timeout: 200) { url }
        fetch: evaluate(content: "fetch('/json').then((response) => response.status)") { value }
        answered: waitForResponse(url: "*/json", statuses: [200]) { url status time }
        again: evaluate(content: "fetch('/plain').then((response) => response.status)") { value }
        either: waitForRequest(url: "*/nothing-like-this", method: GET, timeout: 5000) { url }
        soon: evaluate(content: "setTimeout(() => fetch('/plain', { method: 'POST' }), 200)") { time }
        upcoming: waitForRequest(url: "*/plain", method: POST, operator: and, timeout: 5000) { url }
        gone: evaluate(content: "fetch('/status/404').then((response) => response.status)") { value }
        notFound: waitForResponse(codes: [404]) { url status }
      }`,
      { variables: { home: site.url('/') } },
    );
    assert.equal(at(reply.data, 'duringGoto', 'url'), site.url('/pixel.png'));
    assert.equal(at(reply.data, 'tooLate'), null);
    assert.deepEqual(at(reply.data, 'fetch'), { value: '200' });
    assert.equal(at(reply.data, 'answered', 'url'), site.url('/json'));
    assert.equal(at(reply.data, 'answered', 'status'), 200);
    // Filters are alternatives unless the step says "and".
    assert.equal(at(reply.data, 'either', 'url'), site.url('/plain'));
    assert.equal(at(reply.data, 'upcoming', 'url'), site.url('/plain'));
    assert.equal(site.requests.filter((request) => request.path === '/plain' && request.method === 'POST').length, 1);
    assert.deepEqual(at(reply.data, 'notFound'), { url: site.url('/status/404'), status: 404 });
    assert.equal(reply.errors.length, 1);
    errorAt(reply, 'tooLate');
  });

  test('click, type, select, checkbox and hover drive a form', async () => {
    const reply = await run(
      server,
      `mutation ($form: String!) {
        goto(url: $form) { status }
        type(selector: "#name", text: "Ada Lovelace", delay: [1, 3]) { selector text x y time }
        checkbox(selector: "#agree", checked: true) { selector x y time }
        again: checkbox(selector: "#agree", checked: true) { time }
        select(selector: "#color", value: "blue") { selector value time }
        hover(selector: "#hover") { selector x y time }
        hovered: text(selector: "#hover") { text }
        click(selector: "#submit") { selector x y time navigation { status } }
        result: text(selector: "#result") { text }
        unchecked: checkbox(selector: "#agree", checked: false) { time }
        state: evaluate(content: "document.querySelector('#agree').checked") { value }
        many: select(selector: "#color", value: ["red"]) { value }
        chosen: evaluate(content: "document.querySelector('#color').value") { value }
        point: click(x: 3, y: 3) { selector x y }
        over: hover(x: 4, y: 5) { x y }
        wrongOption: select(selector: "#color", value: "green") { value }
        notSelect: select(selector: "#name", value: "x") { value }
        notBox: checkbox(selector: "#name", checked: true) { time }
        noTarget: click { time }
        hidden: click(selector: "#ghost", visible: true, wait: false) { time }
      }`,
      { variables: { form: site.url('/form') } },
    );
    assert.equal(at(reply.data, 'type', 'selector'), '#name');
    assert.equal(at(reply.data, 'type', 'text'), 'Ada Lovelace');
    assert.ok(number(reply.data, 'type', 'x') > 0 && number(reply.data, 'type', 'y') > 0);
    assert.equal(at(reply.data, 'checkbox', 'selector'), '#agree');
    assert.deepEqual(at(reply.data, 'select'), {
      selector: '#color',
      value: 'blue',
      time: at(reply.data, 'select', 'time'),
    });
    assert.equal(at(reply.data, 'hovered', 'text'), 'hovered');
    assert.equal(at(reply.data, 'click', 'navigation'), null);
    assert.equal(at(reply.data, 'result', 'text'), 'submitted:Ada Lovelace:true:blue');
    assert.equal(at(reply.data, 'state', 'value'), 'false');
    assert.deepEqual(at(reply.data, 'many', 'value'), ['red']);
    assert.equal(at(reply.data, 'chosen', 'value'), 'red');
    assert.deepEqual(at(reply.data, 'point'), { selector: null, x: 3, y: 3 });
    assert.deepEqual(at(reply.data, 'over'), { x: 4, y: 5 });
    assert.match(errorAt(reply, 'wrongOption').message, /green/);
    assert.match(errorAt(reply, 'notSelect').message, /not a select/);
    assert.match(errorAt(reply, 'notBox').message, /not a checkbox/);
    assert.match(errorAt(reply, 'noTarget').message, /selector/);
    assert.match(errorAt(reply, 'hidden').message, /#ghost/);
    assert.equal(reply.errors.length, 5);
  });

  test('click can wait for the navigation it starts', async () => {
    const reply = await run(
      server,
      `mutation ($home: String!) {
        goto(url: $home) { status }
        click(selector: "#plain-link", waitUntil: load) { selector navigation { status url } }
        url { url }
        stuck: click(x: 1, y: 1, waitUntil: load, timeout: 300) { time }
      }`,
      { variables: { home: site.url('/') } },
    );
    assert.deepEqual(at(reply.data, 'click'), {
      selector: '#plain-link',
      navigation: { status: 200, url: site.url('/plain') },
    });
    assert.equal(at(reply.data, 'url', 'url'), site.url('/plain'));
    assert.match(errorAt(reply, 'stuck').message, /no navigation/);
  });

  test('scroll brings elements into view, moves to a position and walks through the page', async () => {
    const reply = await run(
      server,
      `mutation ($tall: String!) {
        goto(url: $tall) { status }
        toElement: scroll(selector: "#bottom") { selector x y time }
        toTop: scroll(x: 0, y: 0) { selector x y }
        toMiddle: scroll(y: 500) { y }
        through: scroll(throughPage: true, timeout: 10000) { y }
        nothing: scroll { y }
      }`,
      { variables: { tall: site.url('/tall') } },
    );
    assert.equal(at(reply.data, 'toElement', 'selector'), '#bottom');
    assert.ok(number(reply.data, 'toElement', 'y') > 1000);
    assert.deepEqual(at(reply.data, 'toTop'), { selector: null, x: 0, y: 0 });
    assert.equal(at(reply.data, 'toMiddle', 'y'), 500);
    assert.ok(number(reply.data, 'through', 'y') > 2000);
    assert.match(errorAt(reply, 'nothing').message, /selector/);
  });

  test('text, html, markdown, title and url read the page', async () => {
    const reply = await run(
      server,
      `mutation ($home: String!, $article: String!) {
        goto(url: $home) { status }
        title { title }
        url { url }
        heading: text(selector: "h1") { text time }
        page: text { text }
        whole: html { html time }
        lead: html(selector: ".lead") { html }
        bare: html(selector: "body", clean: { removeNonTextNodes: true, removeAttributes: true }) { html }
        allowed: html(selector: ".lead", clean: { attributes: ["href"] }) { html }
        denied: html(selector: ".lead", clean: { attributes: ["id"], mode: DENY }) { html }
        dropped: html(selector: "body", clean: { selectors: ["ul", "script"] }) { html }
        cut: text(selector: "h1", clean: { regexes: ["\\\\s*from the fixture"] }) { text }
        kept: text(selector: "h1", clean: { regexes: ["Hello"], removeRegex: false }) { text }
        moved: html(selector: "#pixel", rewrite: { baseURL: $home, resources: [{ url: "/pixel.png", path: "assets/pixel.png" }] }) { html }
        link: markdown(selector: ".lead") { markdown time }
        absent: text(selector: "#nope", timeout: 200) { text }
        badPattern: text(selector: "h1", clean: { regexes: ["("] }) { text }
        article: goto(url: $article) { status }
        markdown { markdown }
      }`,
      { variables: { home: site.url('/'), article: site.url('/article') } },
    );
    assert.equal(at(reply.data, 'title', 'title'), 'Fixture Home');
    assert.equal(at(reply.data, 'url', 'url'), site.url('/'));
    assert.equal(at(reply.data, 'heading', 'text'), 'Hello from the fixture');
    assert.match(text(reply.data, 'page', 'text'), /A paragraph with a link\./);
    assert.doesNotMatch(text(reply.data, 'page', 'text'), /fixtureScriptLoaded|createElement/);
    assert.match(text(reply.data, 'whole', 'html'), /^<!DOCTYPE html><html lang="en">/);
    assert.match(text(reply.data, 'whole', 'html'), /<script src="\/script.js">/);
    assert.match(
      text(reply.data, 'lead', 'html'),
      /^<p class="lead">A paragraph with <a id="plain-link" href="\/plain">/,
    );
    const bare = text(reply.data, 'bare', 'html');
    assert.match(bare, /<h1>Hello from the fixture<\/h1>/);
    assert.doesNotMatch(bare, /<script|<img|id=|href=/);
    assert.equal(at(reply.data, 'allowed', 'html'), '<p>A paragraph with <a href="/plain">a link</a>.</p>');
    assert.equal(at(reply.data, 'denied', 'html'), '<p class="lead">A paragraph with <a href="/plain">a link</a>.</p>');
    assert.doesNotMatch(text(reply.data, 'dropped', 'html'), /<ul|<script/);
    assert.match(text(reply.data, 'dropped', 'html'), /<h1 id="title">/);
    assert.equal(at(reply.data, 'cut', 'text'), 'Hello');
    assert.equal(at(reply.data, 'kept', 'text'), 'Hello from the fixture');
    assert.match(text(reply.data, 'moved', 'html'), /src="assets\/pixel.png"/);
    assert.equal(at(reply.data, 'link', 'markdown'), `A paragraph with [a link](${site.url('/plain')}).`);
    assert.equal(at(reply.data, 'absent'), null);
    assert.match(errorAt(reply, 'badPattern').message, /regular expression/);
    assert.equal(reply.errors.length, 2);

    const markdown = text(reply.data, 'markdown', 'markdown');
    assert.match(markdown, /^# An Article About Harbours$/m);
    assert.match(markdown, /^## Tides$/m);
    assert.match(markdown, new RegExp(`\\[more\\]\\(${site.url('/page/2').replaceAll('/', '\\/')}\\)`));
  });

  test('querySelector, querySelectorAll and mapSelector describe elements', async () => {
    const reply = await run(
      server,
      `mutation ($home: String!) {
        goto(url: $home) { status }
        one: querySelector(selector: "h1") { id className localName innerText innerHTML outerHTML childElementCount }
        none: querySelector(selector: "#nope", timeout: 150) { id }
        links: querySelectorAll(selector: "a") { localName innerText }
        noLinks: querySelectorAll(selector: "video", timeout: 150) { localName }
        visibleOnly: querySelectorAll(selector: "h1, script", visible: true, timeout: 500) { localName }
        script: querySelector(selector: "document.querySelector('ul').firstElementChild") { localName innerText }
        collection: querySelectorAll(selector: "Array.from(document.links)") { localName }
        items: mapSelector(selector: "li") {
          innerText
          link: mapSelector(selector: "a") { innerText id href: attribute(name: "href") { name value } }
          nothing: mapSelector(selector: "img") { id }
        }
        lead: mapSelector(selector: ".lead") { id class innerHTML missing: attribute(name: "data-x") { value } }
        empty: mapSelector(selector: ".nope", wait: false) { innerText }
        waited: mapSelector(selector: ".nope", timeout: 150) { innerText }
        badNested: mapSelector(selector: "li") { broken: mapSelector(selector: "a[") { id } }
        broken: querySelector(selector: "a[", timeout: 150) { id }
      }`,
      { variables: { home: site.url('/') } },
    );
    assert.deepEqual(at(reply.data, 'one'), {
      id: 'title',
      className: '',
      localName: 'h1',
      innerText: 'Hello from the fixture',
      innerHTML: 'Hello from the fixture',
      outerHTML: '<h1 id="title">Hello from the fixture</h1>',
      childElementCount: 0,
    });
    assert.equal(at(reply.data, 'none'), null);
    assert.deepEqual(at(reply.data, 'links'), [
      { localName: 'a', innerText: 'a link' },
      { localName: 'a', innerText: 'Page one' },
      { localName: 'a', innerText: 'Article' },
    ]);
    assert.deepEqual(at(reply.data, 'noLinks'), []);
    assert.deepEqual(at(reply.data, 'visibleOnly'), [{ localName: 'h1' }]);
    assert.deepEqual(at(reply.data, 'script'), { localName: 'li', innerText: 'Page one' });
    assert.equal(list(reply.data, 'collection').length, 3);
    assert.deepEqual(at(reply.data, 'items'), [
      {
        innerText: 'Page one',
        link: [{ innerText: 'Page one', id: '', href: { name: 'href', value: '/page/1' } }],
        nothing: null,
      },
      {
        innerText: 'Article',
        link: [{ innerText: 'Article', id: '', href: { name: 'href', value: '/article' } }],
        nothing: null,
      },
    ]);
    assert.deepEqual(at(reply.data, 'lead'), [
      {
        id: '',
        class: ['lead'],
        innerHTML: 'A paragraph with <a id="plain-link" href="/plain">a link</a>.',
        missing: null,
      },
    ]);
    assert.equal(at(reply.data, 'empty'), null);
    assert.equal(at(reply.data, 'waited'), null);
    assert.deepEqual(at(reply.data, 'badNested'), [{ broken: null }, { broken: null }]);
    assert.match(errorAt(reply, 'badNested', 0, 'broken').message, /not valid CSS/);
    assert.equal(at(reply.data, 'broken'), null);
    assert.match(errorAt(reply, 'broken').message, /a\[/);
    assert.equal(reply.errors.length, 3);
  });

  test('evaluate runs expressions, function bodies and fetched scripts, and reports failures', async () => {
    const reply = await run(
      server,
      `mutation ($home: String!, $script: String!) {
        goto(url: $home) { status }
        expression: evaluate(content: "1 + 1") { value time }
        string: evaluate(content: "document.title;") { value }
        body: evaluate(content: "const n = 20; return n + 1;") { value }
        asyncBody: evaluate(content: "const response = await fetch('/json'); return await response.json();") { value }
        promise: evaluate(content: "new Promise((resolve) => setTimeout(() => resolve('later'), 50))") { value }
        object: evaluate(content: "({ a: [1, 2], b: null })") { value }
        nothing: evaluate(content: "undefined") { value }
        flag: evaluate(content: "false") { value }
        throws: evaluate(content: "throw new Error('boom')") { value }
        rejects: evaluate(content: "Promise.reject(new TypeError('nope'))") { value }
        syntax: evaluate(content: "this is not javascript") { value }
        remote: evaluate(url: $script) { value }
        loaded: evaluate(content: "window.fixtureScriptLoaded") { value }
        spinning: evaluate(content: "while (true) {}", timeout: 400) { value }
        waiting: evaluate(content: "new Promise(() => {})", timeout: 300) { value }
        alive: evaluate(content: "'still usable'") { value }
        neither: evaluate { value }
        both: evaluate(content: "1", url: $script) { value }
      }`,
      { variables: { home: site.url('/'), script: site.url('/script.js') } },
    );
    assert.equal(at(reply.data, 'expression', 'value'), '2');
    assert.ok(number(reply.data, 'expression', 'time') >= 0);
    assert.equal(at(reply.data, 'string', 'value'), 'Fixture Home');
    assert.equal(at(reply.data, 'body', 'value'), '21');
    assert.deepEqual(JSON.parse(text(reply.data, 'asyncBody', 'value')), { ok: true, items: [1, 2, 3] });
    assert.equal(at(reply.data, 'promise', 'value'), 'later');
    assert.equal(at(reply.data, 'object', 'value'), '{"a":[1,2],"b":null}');
    assert.equal(at(reply.data, 'nothing', 'value'), null);
    assert.equal(at(reply.data, 'flag', 'value'), 'false');
    assert.match(errorAt(reply, 'throws').message, /Error: boom/);
    assert.match(errorAt(reply, 'rejects').message, /TypeError: nope/);
    assert.match(errorAt(reply, 'syntax').message, /could not be compiled: SyntaxError/);
    assert.equal(at(reply.data, 'remote', 'value'), 'true');
    assert.equal(at(reply.data, 'loaded', 'value'), 'true');
    assert.match(errorAt(reply, 'spinning').message, /400 ms/);
    assert.match(errorAt(reply, 'waiting').message, /300 ms/);
    assert.equal(at(reply.data, 'alive', 'value'), 'still usable');
    assert.match(errorAt(reply, 'neither').message, /content/);
    assert.match(errorAt(reply, 'both').message, /content/);
    assert.equal(reply.errors.length, 7);
  });

  test('cookies are stored, sent with requests and listed', async () => {
    const expires = Math.floor(Date.now() / 1000) + 86_400;
    const reply = await run(
      server,
      `mutation ($home: String!, $cookies: String!, $expires: Float!) {
        early: cookies(cookies: [{ name: "homeless", value: "1" }]) { time }
        goto(url: $home) { status }
        set: cookies(cookies: [
          { name: "session", value: "abc", url: $home }
          { name: "theme", value: "dark", domain: "127.0.0.1", path: "/", httpOnly: true, sameSite: Lax, expires: $expires }
          { name: "here", value: "page" }
        ]) { cookies { name value domain path httpOnly secure sameSite expires url } time }
        page: goto(url: $cookies) { status }
        sent: text(selector: "#cookies") { text }
        after: cookies { cookies { name value } }
      }`,
      { variables: { home: site.url('/'), cookies: site.url('/cookies'), expires } },
    );
    assert.match(errorAt(reply, 'early').message, /domain/);
    const stored = list(reply.data, 'set', 'cookies');
    const theme = stored.find((cookie) => at(cookie, 'name') === 'theme');
    assert.deepEqual(theme, {
      name: 'theme',
      value: 'dark',
      domain: '127.0.0.1',
      path: '/',
      httpOnly: true,
      secure: false,
      sameSite: 'Lax',
      expires,
      url: 'http://127.0.0.1/',
    });
    const session = stored.find((cookie) => at(cookie, 'name') === 'session');
    assert.equal(at(session, 'value'), 'abc');
    assert.equal(at(session, 'expires'), -1);
    const sent = text(reply.data, 'sent', 'text');
    for (const pair of ['session=abc', 'theme=dark', 'here=page']) assert.ok(sent.includes(pair), sent);
    const names = list(reply.data, 'after', 'cookies').map((cookie) => at(cookie, 'name'));
    assert.deepEqual(names.sort(), ['fixture', 'here', 'session', 'theme']);
    assert.equal(reply.errors.length, 1);
  });

  test('screenshot captures the viewport, the page, a region and an element', async () => {
    const reply = await run(
      server,
      `mutation ($home: String!) {
        goto(url: $home) { status }
        viewport: screenshot { base64 format time }
        page: screenshot(type: jpeg, quality: 60, fullPage: true) { base64 format }
        element: screenshot(selector: "h1") { base64 format }
        region: screenshot(clip: { x: 0, y: 0, width: 50, height: 40 }) { base64 }
        settled: screenshot(type: webp, waitForImages: true, omitBackground: true, optimizeForSpeed: true) { base64 format }
        pngQuality: screenshot(quality: 50) { base64 }
        clash: screenshot(fullPage: true, clip: { x: 0, y: 0, width: 5, height: 5 }) { base64 }
        halfClip: screenshot(clip: { x: 0, y: 0 }) { base64 }
        noElement: screenshot(selector: "#nope", timeout: 200) { base64 }
      }`,
      { variables: { home: site.url('/') } },
    );
    const png = bytes(reply.data, 'viewport', 'base64');
    assert.equal(png.subarray(1, 4).toString('latin1'), 'PNG');
    assert.equal(at(reply.data, 'viewport', 'format'), 'png');
    assert.deepEqual([...bytes(reply.data, 'page', 'base64').subarray(0, 3)], [0xff, 0xd8, 0xff]);
    assert.equal(at(reply.data, 'page', 'format'), 'jpeg');
    assert.equal(bytes(reply.data, 'element', 'base64').subarray(1, 4).toString('latin1'), 'PNG');
    const region = bytes(reply.data, 'region', 'base64');
    assert.deepEqual([region.readUInt32BE(16), region.readUInt32BE(20)], [50, 40]);
    assert.equal(bytes(reply.data, 'settled', 'base64').subarray(8, 12).toString('latin1'), 'WEBP');
    assert.match(errorAt(reply, 'pngQuality').message, /quality/);
    assert.match(errorAt(reply, 'clash').message, /clip/);
    assert.match(errorAt(reply, 'halfClip').message, /clip/);
    assert.match(errorAt(reply, 'noElement').message, /#nope/);
    assert.equal(reply.errors.length, 4);
  });

  test('pdf prints the page', async () => {
    const reply = await run(
      server,
      `mutation ($article: String!) {
        goto(url: $article) { status }
        plain: pdf { base64 size time }
        styled: pdf(
          format: a5, landscape: true, printBackground: true, scale: 0.8, pageRanges: "1",
          marginTop: "1cm", marginBottom: 20, marginLeft: "5mm", marginRight: "0.2in",
          displayHeaderFooter: true, headerTemplate: "<span class='title'></span>", footerTemplate: "<span class='pageNumber'></span>",
          waitForFonts: true, waitForImages: true, generateTaggedPDF: true, generateDocumentOutline: false, transferMode: "ReturnAsStream"
        ) { size }
        sized: pdf(width: "10in", height: 500, preferCSSPageSize: false, omitBackground: true) { size }
        single: pdf(fullPage: true) { base64 size }
        badMargin: pdf(marginTop: "1 furlong") { size }
        badMode: pdf(transferMode: "Carrier pigeon") { size }
        badScale: pdf(scale: 9) { size }
      }`,
      { variables: { article: site.url('/article') } },
    );
    const plain = bytes(reply.data, 'plain', 'base64');
    assert.equal(plain.subarray(0, 5).toString('latin1'), '%PDF-');
    assert.equal(at(reply.data, 'plain', 'size'), plain.length);
    assert.ok(number(reply.data, 'styled', 'size') > 500);
    assert.ok(number(reply.data, 'sized', 'size') > 500);
    const single = bytes(reply.data, 'single', 'base64').toString('latin1');
    assert.equal((single.match(/\/Type\s*\/Page\b/g) ?? []).length, 1, 'fullPage must print a single sheet');
    assert.match(errorAt(reply, 'badMargin').message, /marginTop/);
    assert.match(errorAt(reply, 'badMode').message, /transferMode/);
    errorAt(reply, 'badScale');
    assert.equal(reply.errors.length, 3);
  });

  test('a selector starting with < reaches into iframes', async () => {
    const reply = await run(
      server,
      `mutation ($url: String!) {
        goto(url: $url, waitUntil: networkIdle) { status }
        plain: querySelector(selector: "#inner-button", timeout: 150) { id }
        deep: querySelector(selector: "< #inner-button") { id innerText localName }
        click(selector: "< #inner-button") { selector x y }
        clicked: text(selector: "< #inner-button") { text }
        byFrame: text(selector: "< */inner #inner-button") { text }
        wrongFrame: querySelector(selector: "< */elsewhere #inner-button", timeout: 150) { id }
        hostToo: querySelectorAll(selector: "< h1, button") { localName }
        hover(selector: "< #inner-button") { x y }
        waited: waitForSelector(selector: "< #inner-button", visible: true) { selector }
        mapped: mapSelector(selector: "< button") { id innerText }
        inFrame: if(selector: "< #inner-button") { url { url } }
        shot: screenshot(selector: "< #inner-button") { base64 }
        empty: querySelector(selector: "<") { id }
      }`,
      { variables: { url: site.url('/iframe') } },
    );
    assert.equal(at(reply.data, 'plain'), null);
    assert.deepEqual(at(reply.data, 'deep'), { id: 'inner-button', innerText: 'Inner', localName: 'button' });
    assert.equal(at(reply.data, 'click', 'selector'), '< #inner-button');
    assert.ok(number(reply.data, 'click', 'x') > 0 && number(reply.data, 'click', 'y') > 0);
    assert.equal(at(reply.data, 'clicked', 'text'), 'clicked');
    assert.equal(at(reply.data, 'byFrame', 'text'), 'clicked');
    assert.equal(at(reply.data, 'wrongFrame'), null);
    assert.deepEqual(at(reply.data, 'hostToo'), [{ localName: 'h1' }, { localName: 'button' }]);
    assert.equal(at(reply.data, 'waited', 'selector'), '< #inner-button');
    assert.deepEqual(at(reply.data, 'mapped'), [{ id: 'inner-button', innerText: 'clicked' }]);
    assert.equal(at(reply.data, 'inFrame', 'url', 'url'), site.url('/iframe'));
    assert.equal(bytes(reply.data, 'shot', 'base64').subarray(1, 4).toString('latin1'), 'PNG');
    assert.match(errorAt(reply, 'empty').message, /CSS selector after "<"/);
    assert.equal(reply.errors.length, 1);
  });

  test('a selector starting with < reaches into open shadow roots', async () => {
    const reply = await run(
      server,
      `mutation ($url: String!) {
        goto(url: $url) { status }
        plain: querySelector(selector: "#shadow-button", timeout: 150) { id }
        deep: querySelector(selector: "<#shadow-button") { id innerText }
        click(selector: "< #shadow-button") { x y }
        clicked: text(selector: "< #shadow-button") { text }
        html(selector: "< #shadow-button") { html }
        all: querySelectorAll(selector: "< #host, #shadow-button") { id }
        absent: ifnot(selector: "< #inner-button") { title { title } }
      }`,
      { variables: { url: site.url('/shadow') } },
    );
    assertNoErrors(reply);
    assert.equal(at(reply.data, 'plain'), null);
    assert.deepEqual(at(reply.data, 'deep'), { id: 'shadow-button', innerText: 'Shadow' });
    assert.equal(at(reply.data, 'clicked', 'text'), 'clicked');
    assert.equal(at(reply.data, 'html', 'html'), '<button id="shadow-button">clicked</button>');
    assert.deepEqual(at(reply.data, 'all'), [{ id: 'host' }, { id: 'shadow-button' }]);
    assert.equal(at(reply.data, 'absent', 'title', 'title'), 'Shadow');
  });

  test('request and response list traffic; reject and fulfill change it', async () => {
    const reply = await run(
      server,
      `mutation ($blocked: String!, $open: String!) {
        reject(type: [image]) { enabled time }
        fulfill(
          url: ["*/json"], status: 201, contentType: "application/json",
          body: "{\\"mocked\\":true}", headers: [{ name: "x-mock", value: "yes" }]
        ) { time }
        binary: fulfill(url: ["*/blob"], method: [GET], operator: and, base64Body: "aGVsbG8=", contentType: "text/plain") { time }
        first: goto(url: $blocked, waitUntil: networkIdle) { status }
        mocked: evaluate(content: "const r = await fetch('/json'); return r.status + ':' + r.headers.get('x-mock') + ':' + (await r.text());") { value }
        blob: evaluate(content: "fetch('/blob').then((r) => r.text())") { value }
        scripts: request(url: ["*/script.js"], method: [GET], operator: and) { url method type headers { name value } }
        styles: response(url: ["*/style.css"], status: [200], operator: and) { url status method type body base64Encoded headers { name value } }
        documents: response(type: [document], wait: false) { url status body base64Encoded }
        everything: request(wait: false) { url }
        nothing: request(url: ["*/never"], wait: false) { url }
        late: request(url: ["*/never"], timeout: 200) { url }
        pattern: reject(regex: ["a+"]) { enabled }
        mockPattern: fulfill(regex: ["a+"], body: "x") { time }
        unfiltered: reject { enabled }
        off: reject(enabled: false) { enabled time }
        second: goto(url: $open, waitUntil: networkIdle) { status }
        images: response(type: [image]) { url status body base64Encoded }
      }`,
      { variables: { blocked: site.url('/?case=rejecting'), open: site.url('/?case=open') } },
    );
    assert.equal(at(reply.data, 'reject', 'enabled'), true);
    assert.equal(at(reply.data, 'first', 'status'), 200);
    assert.equal(at(reply.data, 'mocked', 'value'), '201:yes:{"mocked":true}');
    assert.equal(at(reply.data, 'blob', 'value'), 'hello');

    const scripts = list(reply.data, 'scripts');
    assert.equal(scripts.length, 1);
    assert.equal(at(scripts[0], 'url'), site.url('/script.js'));
    assert.equal(at(scripts[0], 'method'), 'GET');
    assert.equal(at(scripts[0], 'type'), 'script');
    assert.ok(list(scripts[0], 'headers').some((header) => at(header, 'name') === 'referer'));

    const styles = list(reply.data, 'styles');
    assert.equal(styles.length, 1);
    assert.equal(at(styles[0], 'status'), 200);
    assert.equal(at(styles[0], 'type'), 'stylesheet');
    assert.equal(at(styles[0], 'base64Encoded'), false);
    assert.match(text(styles[0], 'body'), /font-family:sans-serif/);
    assert.ok(
      list(styles[0], 'headers').some(
        (header) => at(header, 'name') === 'content-type' && at(header, 'value') === 'text/css',
      ),
    );

    const documents = list(reply.data, 'documents');
    assert.equal(documents.length, 1);
    assert.equal(at(documents[0], 'url'), site.url('/?case=rejecting'));
    assert.match(text(documents[0], 'body'), /Hello from the fixture/);
    assert.ok(list(reply.data, 'everything').length >= 5);
    assert.deepEqual(at(reply.data, 'nothing'), []);
    assert.match(errorAt(reply, 'late').message, /200 ms/);
    assert.match(errorAt(reply, 'pattern').message, /regex/);
    assert.match(errorAt(reply, 'mockPattern').message, /regex/);
    assert.match(errorAt(reply, 'unfiltered').message, /every request/);
    assert.equal(at(reply.data, 'off', 'enabled'), false);
    assert.equal(reply.errors.length, 4);

    const images = list(reply.data, 'images');
    assert.equal(images.length, 1);
    assert.equal(at(images[0], 'status'), 200);
    assert.equal(at(images[0], 'base64Encoded'), true);
    assert.equal(bytes(images[0], 'body').subarray(1, 4).toString('latin1'), 'PNG');

    // The blocked image and the mocked requests never left the browser.
    const reached = (path: string, referer: string): number =>
      site.requests.filter((request) => request.path === path && String(request.headers.referer).includes(referer))
        .length;
    assert.equal(reached('/pixel.png', 'case=rejecting'), 0);
    assert.equal(reached('/pixel.png', 'case=open'), 1);
    assert.equal(reached('/json', 'case=rejecting'), 0);
    assert.equal(site.requests.filter((request) => request.path === '/blob').length, 0);
  });

  test('setExtraHTTPHeaders, userAgent and authenticate change what the browser sends', async () => {
    const reply = await run(
      server,
      `mutation ($headers: String!, $auth: String!) {
        setExtraHTTPHeaders(headers: [{ name: "x-test", value: "extra" }, { name: "x-second", value: "two" }]) { headers { name value } time }
        userAgent(userAgent: "TabdockTest/1.0") { userAgent time }
        goto(url: $headers) { status }
        echoed: text(selector: "body") { text }
        navigator: evaluate(content: "navigator.userAgent") { value }
        refused: goto(url: $auth) { status }
        authenticate(username: "user", password: "pass") { url status time }
        allowed: goto(url: $auth) { status }
        secret: text(selector: "#secret") { text }
        scoped: authenticate(username: "user", password: "pass", origin: "https://example.com") { time }
        badName: setExtraHTTPHeaders(headers: [{ name: "bad name", value: "x" }]) { time }
        badValue: setExtraHTTPHeaders(headers: [{ name: "x-a", value: "line\\nbreak" }]) { time }
        badAgent: userAgent(userAgent: "") { userAgent }
      }`,
      { variables: { headers: site.url('/headers'), auth: site.url('/auth') } },
    );
    assert.deepEqual(at(reply.data, 'setExtraHTTPHeaders', 'headers'), [
      { name: 'x-test', value: 'extra' },
      { name: 'x-second', value: 'two' },
    ]);
    assert.equal(at(reply.data, 'userAgent', 'userAgent'), 'TabdockTest/1.0');
    const echoed = JSON.parse(text(reply.data, 'echoed', 'text')) as Record<string, string>;
    assert.equal(echoed['x-test'], 'extra');
    assert.equal(echoed['x-second'], 'two');
    assert.equal(echoed['user-agent'], 'TabdockTest/1.0');
    assert.equal(at(reply.data, 'navigator', 'value'), 'TabdockTest/1.0');
    // Without credentials the browser gives up on a document that asks for them.
    assert.equal(at(reply.data, 'refused'), null);
    assert.match(errorAt(reply, 'refused').message, /ERR_INVALID_AUTH_CREDENTIALS/);
    assert.equal(at(reply.data, 'authenticate', 'status'), null);
    assert.equal(at(reply.data, 'allowed', 'status'), 200);
    assert.equal(at(reply.data, 'secret', 'text'), 'authenticated');
    assert.match(errorAt(reply, 'scoped').message, /origin/);
    assert.match(errorAt(reply, 'badName').message, /header name/);
    assert.match(errorAt(reply, 'badValue').message, /line break/);
    errorAt(reply, 'badAgent');
    assert.equal(reply.errors.length, 5);
  });

  test('viewport, emulateMediaType, javaScriptEnabled, the tag steps and preferences change the page', async () => {
    const reply = await run(
      server,
      `mutation ($home: String!) {
        viewport(width: 800, height: 600, deviceScaleFactor: 2) { width height deviceScaleFactor mobile hasTouch landscape time }
        goto(url: $home) { status }
        size: evaluate(content: "innerWidth + 'x' + innerHeight + '@' + devicePixelRatio") { value }
        emulateMediaType(type: print) { type time }
        print: evaluate(content: "matchMedia('print').matches") { value }
        screen: emulateMediaType(type: screen) { type }
        current: javaScriptEnabled { enabled time }
        off: javaScriptEnabled(enabled: false) { enabled }
        without: goto(url: $home) { status }
        ranScripts: evaluate(content: "typeof window.fixtureScriptLoaded") { value }
        on: javaScriptEnabled(enabled: true) { enabled }
        with: goto(url: $home) { status }
        addScriptTag(content: "window.injected = 6 * 7", id: "injected-script") { time }
        injected: evaluate(content: "window.injected + ':' + document.querySelector('#injected-script').localName") { value }
        module: addScriptTag(content: "window.moduleRan = true", type: "module") { time }
        byUrl: addScriptTag(url: "/script.js") { time }
        addStyleTag(content: "h1 { display: none }") { time }
        display: evaluate(content: "getComputedStyle(document.querySelector('h1')).display") { value }
        sheet: addStyleTag(url: "/style.css") { time }
        noSource: addScriptTag { time }
        twoSources: addStyleTag(url: "/style.css", content: "p {}") { time }
        preferences(timeout: 250) { timeout }
        quick: waitForSelector(selector: "#never") { time }
        tiny: viewport(width: 0, height: 10) { width }
        scaled: viewport(width: 10, height: 10, deviceScaleFactor: 50) { width }
        forever: preferences(timeout: -5) { timeout }
      }`,
      { variables: { home: site.url('/') } },
    );
    assert.deepEqual(at(reply.data, 'viewport'), {
      width: 800,
      height: 600,
      deviceScaleFactor: 2,
      mobile: false,
      hasTouch: false,
      landscape: false,
      time: at(reply.data, 'viewport', 'time'),
    });
    assert.equal(at(reply.data, 'size', 'value'), '800x600@2');
    assert.equal(at(reply.data, 'emulateMediaType', 'type'), 'print');
    assert.equal(at(reply.data, 'print', 'value'), 'true');
    assert.equal(at(reply.data, 'current', 'enabled'), true);
    assert.equal(at(reply.data, 'off', 'enabled'), false);
    assert.equal(at(reply.data, 'ranScripts', 'value'), 'undefined');
    assert.equal(at(reply.data, 'on', 'enabled'), true);
    assert.equal(at(reply.data, 'injected', 'value'), '42:script');
    assert.equal(at(reply.data, 'display', 'value'), 'none');
    for (const name of ['module', 'byUrl', 'sheet']) assert.ok(number(reply.data, name, 'time') >= 0, name);
    assert.match(errorAt(reply, 'noSource').message, /url/);
    assert.match(errorAt(reply, 'twoSources').message, /url/);
    assert.equal(at(reply.data, 'preferences', 'timeout'), 250);
    assert.match(errorAt(reply, 'quick').message, /250 ms/);
    assert.match(errorAt(reply, 'tiny').message, /width/);
    assert.match(errorAt(reply, 'scaled').message, /deviceScaleFactor/);
    assert.match(errorAt(reply, 'forever').message, /timeout/);
    assert.equal(reply.errors.length, 6);
  });

  test('windows lists the open tabs and switchToWindow moves between them', async () => {
    const reply = await run(
      server,
      `mutation ($home: String!) {
        goto(url: $home) { status }
        opened: evaluate(content: "window.open('/page/1') !== null") { value }
        switchToWindow(url: "*/page/1", waitUntil: load) { success error title url navigation { url status } }
        popup: title { title }
        windows { targetId url title active browserContextId }
        byTitle: switchToWindow(title: "Fixture*") { success title }
        home: url { url }
        newest: switchToWindow(newest: true, waitUntil: domContentLoaded) { success url }
        missing: switchToWindow(title: "No such window", timeout: 300) { success error title url }
        unknownTarget: switchToWindow(targetId: "0000", timeout: 200) { success error }
        still: title { title }
        vague: switchToWindow { success }
      }`,
      { variables: { home: site.url('/') } },
    );
    assert.equal(at(reply.data, 'opened', 'value'), 'true');
    assert.deepEqual(at(reply.data, 'switchToWindow'), {
      success: true,
      error: null,
      title: 'Page 1',
      url: site.url('/page/1'),
      navigation: { url: site.url('/page/1'), status: null },
    });
    assert.equal(at(reply.data, 'popup', 'title'), 'Page 1');

    const windows = list(reply.data, 'windows');
    const urls = windows.map((window) => at(window, 'url'));
    assert.ok(urls.includes(site.url('/')) && urls.includes(site.url('/page/1')), JSON.stringify(urls));
    const active = windows.filter((window) => at(window, 'active') === true);
    assert.equal(active.length, 1);
    assert.equal(at(active[0], 'url'), site.url('/page/1'));
    for (const window of windows) assert.match(text(window, 'targetId'), /^[0-9A-F]{32}$/);

    assert.deepEqual(at(reply.data, 'byTitle'), { success: true, title: 'Fixture Home' });
    assert.equal(at(reply.data, 'home', 'url'), site.url('/'));
    assert.deepEqual(at(reply.data, 'newest'), { success: true, url: site.url('/page/1') });
    assert.equal(at(reply.data, 'missing', 'success'), false);
    assert.match(text(reply.data, 'missing', 'error'), /300 ms/);
    assert.equal(at(reply.data, 'unknownTarget', 'success'), false);
    assert.equal(at(reply.data, 'still', 'title'), 'Page 1');
    assert.match(errorAt(reply, 'vague').message, /targetId/);
    assert.equal(reply.errors.length, 1);
  });

  test('steps that depend on an outside service fail on their own with a reason', async () => {
    const reply = await run(
      server,
      `mutation ($home: String!) {
        goto(url: $home) { status }
        findSecrets(query: "bank") { ok items { title } }
        loadSecret(ref: "vault/item") { ok }
        saveSecret(title: "t", username: "u", password: "p") { ok }
        updateSecret(vaultId: "v", itemId: "i") { ok }
        signInStatus { outcome }
        solve(type: recaptcha) { found solved token }
        solveImageCaptcha(captchaSelector: "#captcha", inputSelector: "#answer") { solved }
        verify(type: cloudflare) { solved }
        proxy(country: US, url: ["*"]) { time }
        own: proxy(server: "http://proxy.example:8080") { time }
        stopSessionRecording { success }
        after: title { title }
      }`,
      { variables: { home: site.url('/') } },
    );
    const names = Object.keys(UNSUPPORTED_STEPS);
    assert.equal(names.length, 10);
    for (const name of names) {
      assert.equal(at(reply.data, name), null, name);
      const { message } = errorAt(reply, name);
      assert.match(message, new RegExp(`^${name} is not available: `), name);
      assert.ok(message.length > 40, `${name} should say why`);
    }
    assert.match(errorAt(reply, 'solve').message, /CAPTCHA/);
    assert.match(errorAt(reply, 'proxy').message, /externalProxyServer/);
    assert.match(errorAt(reply, 'loadSecret').message, /secret store/);
    errorAt(reply, 'own');
    assert.equal(reply.errors.length, names.length + 1);
    assert.equal(at(reply.data, 'after', 'title'), 'Fixture Home');
  });

  test('liveURL and closeLiveURL delegate to the live-view service, and fail cleanly without one', async () => {
    const original = server.services.live;
    const calls: Array<{
      browser: ManagedBrowser;
      targetId: string;
      options: Record<string, unknown>;
      base: PublicBase;
    }> = [];
    const closed: string[] = [];
    const fake: LiveService = {
      create: async (browser, targetId, options, publicBase) => {
        if (options.quality === 1) throw new BadRequest('Invalid request: quality is too low for this test.');
        calls.push({ browser, targetId, options, base: publicBase });
        return { liveURL: `${publicBase.http}/live/view-${calls.length}`, liveURLId: `view-${calls.length}` };
      },
      close: async (liveURLId) => {
        closed.push(liveURLId);
        return liveURLId.startsWith('view-');
      },
    };
    const document = `mutation ($home: String!) {
      goto(url: $home) { status }
      liveURL(timeout: 60000, quality: 50, interactable: false) { browserId browserExpiresAt targetId liveURLId liveURL timeout }
      refused: liveURL(quality: 1) { liveURL }
      foreign: liveURL(targetId: "NOT-A-TARGET") { liveURL }
      closeLiveURL(liveURLId: "view-1") { liveURLId }
      unknown: closeLiveURL(liveURLId: "other") { liveURLId }
      after: title { title }
    }`;

    try {
      server.services.live = null;
      const without = await run(server, document, { variables: { home: site.url('/') } });
      for (const name of ['liveURL', 'refused', 'foreign', 'closeLiveURL', 'unknown']) {
        assert.equal(at(without.data, name), null, name);
        assert.match(errorAt(without, name).message, /live-view module/, name);
      }
      assert.equal(at(without.data, 'after', 'title'), 'Fixture Home');

      server.services.live = fake;
      const reply = await run(server, document, { variables: { home: site.url('/') } });
      assert.equal(calls.length, 1);
      const call = calls[0];
      assert.ok(call);
      // Only what the document spelled out is passed on; the schema's own defaults are not.
      assert.deepEqual(call.options, { timeout: 60000, quality: 50, interactable: false });
      assert.match(call.targetId, /^[0-9A-F]{32}$/);
      assert.deepEqual(call.base, { http: server.http, ws: server.ws });
      assert.deepEqual(at(reply.data, 'liveURL'), {
        browserId: call.browser.id,
        browserExpiresAt: null,
        targetId: call.targetId,
        liveURLId: 'view-1',
        liveURL: `${server.http}/live/view-1`,
        timeout: 60000,
      });
      assert.match(errorAt(reply, 'refused').message, /quality is too low/);
      assert.match(errorAt(reply, 'foreign').message, /targetId/);
      assert.deepEqual(at(reply.data, 'closeLiveURL'), { liveURLId: 'view-1' });
      assert.equal(at(reply.data, 'unknown'), null);
      assert.match(errorAt(reply, 'unknown').message, /liveURLId/);
      assert.deepEqual(closed, ['view-1', 'other']);
      assert.equal(reply.errors.length, 3);

      // A detached view keeps its browser after the request, until the time given.
      const detached = await run(
        server,
        'mutation { liveURL(detached: true, timeout: 20000) { browserId browserExpiresAt liveURLId } }',
      );
      assertNoErrors(detached);
      assert.deepEqual(calls[1]?.options, { timeout: 20000 });
      const kept = server.services.browsers.get(text(detached.data, 'liveURL', 'browserId'));
      assert.ok(kept, 'the browser of a detached view must still be running');
      const expiresAt = number(detached.data, 'liveURL', 'browserExpiresAt');
      assert.ok(expiresAt > Date.now() && expiresAt <= Date.now() + 20_000);
      await server.services.browsers.close(kept);
    } finally {
      server.services.live = original;
    }
  });

  test('reconnect keeps the browser and the reconnect route continues on the same page', async () => {
    const first = await run(
      server,
      `mutation ($form: String!) {
        goto(url: $form) { status }
        type(selector: "#name", text: "kept", delay: [0, 0]) { time }
        reconnect(timeout: 30000) { browserQLEndpoint browserWSEndpoint devtoolsFrontendUrl webSocketDebuggerUrl }
      }`,
      { variables: { form: site.url('/form') } },
    );
    assertNoErrors(first);
    const browsers = server.services.browsers.list();
    assert.equal(browsers.length, 1);
    const browser = browsers[0];
    assert.ok(browser);
    try {
      assert.ok((browser.keepAliveUntil ?? 0) > Date.now());
      const endpoint = text(first.data, 'reconnect', 'browserQLEndpoint');
      assert.equal(endpoint, `${server.http}/chromium/bql/reconnect/${browser.id}`);
      assert.equal(at(first.data, 'reconnect', 'browserWSEndpoint'), `${server.ws}/reconnect/${browser.id}`);
      assert.match(
        text(first.data, 'reconnect', 'webSocketDebuggerUrl'),
        new RegExp(`^${server.ws}/devtools/page/[0-9A-F]{32}$`),
      );
      // Nothing returned may point at the browser's own debugging port.
      assert.notEqual(browser.port, server.port);
      assert.doesNotMatch(JSON.stringify(first.data), new RegExp(`:${browser.port}\\b`));
      assert.match(
        text(first.data, 'reconnect', 'devtoolsFrontendUrl'),
        new RegExp(`=127\\.0\\.0\\.1:${server.port}/`),
      );

      const path = new URL(endpoint).pathname;
      const second = await run(
        server,
        `mutation {
          url { url }
          value: evaluate(content: "document.querySelector('#name').value") { value }
          windows { active }
        }`,
        { path },
      );
      assertNoErrors(second);
      assert.equal(at(second.data, 'url', 'url'), site.url('/form'));
      assert.equal(at(second.data, 'value', 'value'), 'kept');
      assert.equal(server.services.browsers.list().length, 1);

      // One document at a time per browser.
      const slow = post(server, 'mutation { waitForTimeout(time: 1500) { time } }', { path });
      await waitFor(() => browser.connections > 0, 10_000);
      const busy = await post(server, 'mutation { url { url } }', { path });
      assert.equal(busy.status, 429);
      assert.equal((await slow).status, 200);

      const refused = await post(server, 'mutation { url { url }', { path });
      assert.equal(refused.status, 400);
      const stray = await post(server, 'mutation { url { url } }', { path, params: { surprise: '1' } });
      assert.equal(stray.status, 400);
    } finally {
      await server.services.browsers.close(browser);
    }

    const gone = await post(server, 'mutation { url { url } }', { path: `/chromium/bql/reconnect/${browser.id}` });
    assert.equal(gone.status, 404);
  });

  test('the reconnect route refuses browsers that were not kept for it, and reconnect checks its timeout', async () => {
    const reply = await run(
      server,
      `mutation {
        zero: reconnect(timeout: 0) { browserQLEndpoint }
        tooLong: reconnect(timeout: 9000000000) { browserQLEndpoint }
        after: url { url }
      }`,
    );
    assert.match(errorAt(reply, 'zero').message, /timeout/);
    assert.match(errorAt(reply, 'tooLong').message, /timeout/);
    assert.equal(at(reply.data, 'after', 'url'), 'about:blank');
    await waitFor(() => server.services.browsers.list().length === 0, 20_000);

    const lease = await server.services.browsers.acquire(defaultLaunchOptions('chromium'), {
      routePath: '/test',
      initialConnectUrl: '/test',
    });
    try {
      const notKept = await post(server, 'mutation { url { url } }', {
        path: `/chromium/bql/reconnect/${lease.browser.id}`,
      });
      assert.equal(notKept.status, 404);
      assert.doesNotMatch(notKept.contentType, /json/);
    } finally {
      await lease.release();
    }
  });

  test('services.bql.run drives a browser another module owns, on the page it already has', async () => {
    const executor = server.services.bql;
    assert.ok(executor);
    const lease = await server.services.browsers.acquire(defaultLaunchOptions('chromium'), {
      routePath: '/test',
      initialConnectUrl: '/test',
    });
    const { browser } = lease;
    try {
      const target = { browser, base: base(), signal: new AbortController().signal };
      const first = await executor.run(
        {
          query: 'mutation ($url: String!) { goto(url: $url) { status } title { title } windows { url active } }',
          variables: { url: site.url('/page/5') },
        },
        target,
      );
      assert.equal(first.errors, undefined);
      // The browser's one page was used; no second one was opened for the run.
      assert.deepEqual(plain(first.data), {
        goto: { status: 200 },
        title: { title: 'Page 5' },
        windows: [{ url: site.url('/page/5'), active: true }],
      });
      const pages = await server.services.browsers.pages(browser);
      assert.deepEqual(
        pages.map((page) => page.url),
        [site.url('/page/5')],
      );
      assert.equal(browser.connections, 1, 'the run must give its own lease back');

      const second = await executor.run({ query: 'mutation { url { url } }', operationName: null }, target);
      assert.deepEqual(plain(second.data), { url: { url: site.url('/page/5') } });

      const invalid = await executor.run({ query: 'mutation { url { url }' }, target);
      assert.equal(invalid.data, null);
      assert.equal(at(invalid.errors, 0, 'extensions', 'code'), 'GRAPHQL_PARSE_FAILED');

      const withoutBrowser = await executor.run({ query: '{ version }' }, target);
      assert.deepEqual(plain(withoutBrowser.data), { version: server.services.version });

      const controller = new AbortController();
      const stopped = new Error('stopped by the owner');
      const pending = executor.run(
        { query: 'mutation { waitForTimeout(time: 60000) { time } title { title } }' },
        { browser, base: base(), signal: controller.signal },
      );
      setTimeout(() => controller.abort(stopped), 300);
      await assert.rejects(pending, (error) => error === stopped);

      // The cancelled run left the browser usable and unclaimed.
      const afterwards = await executor.run({ query: 'mutation { title { title } }' }, target);
      assert.equal(at(afterwards.data, 'title', 'title'), 'Page 5');
      assert.equal(browser.isClosed, false);
    } finally {
      await lease.release();
    }
  });

  test('every launching route runs documents in its own browser', async (t) => {
    const document = `mutation ($url: String!) {
      goto(url: $url) { status }
      title { title }
      agent: evaluate(content: "navigator.userAgent") { value }
      driven: evaluate(content: "String(navigator.webdriver)") { value }
    }`;
    const variables = { url: site.url('/page/1') };

    for (const path of ['/bql', '/chromium/bql', '/stealth/bql']) {
      const reply = await run(server, document, { path, variables });
      assertNoErrors(reply);
      assert.equal(at(reply.data, 'title', 'title'), 'Page 1', path);
    }

    const plain = await run(server, document, { path: '/chromium/bql', variables });
    const stealth = await run(server, document, { path: '/stealth/bql', variables });
    const visible = await run(server, document, { path: '/stealth/bql', variables, params: { stealth: 'false' } });
    assert.equal(at(plain.data, 'driven', 'value'), 'true');
    assert.equal(at(stealth.data, 'driven', 'value'), 'false');
    assert.equal(at(visible.data, 'driven', 'value'), 'true');

    await waitFor(() => server.services.browsers.list().length === 0, 20_000);

    // A browser that came with the machine may not have run since the machine started. Its first
    // start reads the whole program from disk and can take longer than the request limit the
    // rest of this suite runs under, so these routes get a server that allows for it.
    const patient = await startTestServer({ TIMEOUT: String(COLD_START_LIMIT_MS) });
    try {
      for (const kind of ['chrome', 'edge'] as const) {
        if (!patient.services.browsers.registry.resolve(kind)) {
          t.diagnostic(`${kind} is not installed; its route was not exercised`);
          continue;
        }
        const started = Date.now();
        const reply = await run(patient, document, { path: `/${kind}/bql`, variables });
        t.diagnostic(`${kind} answered its first document after ${Date.now() - started} ms`);
        assertNoErrors(reply);
        assert.equal(at(reply.data, 'title', 'title'), 'Page 1', kind);
        if (kind === 'edge') assert.match(text(reply.data, 'agent', 'value'), /Edg\//);
      }
      await waitFor(() => patient.services.browsers.list().length === 0, 20_000);
    } finally {
      await patient.close();
    }
  });
});
