import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { MAX_DOCUMENT_CHARS, MAX_STEPS } from '../../src/bql/limits.ts';
import { startFixtureSite, type FixtureSite } from '../helpers/fixture-site.ts';
import { startTestServer, waitFor, type TestServer } from '../helpers/server.ts';
import { assertNoErrors, at, errorAt, list, post, postRaw, run, text } from './support.ts';

function code(reply: { errors: Array<{ extensions?: Record<string, unknown> }> }): unknown {
  return reply.errors[0]?.extensions?.code;
}

describe('query language engine', () => {
  let server: TestServer;
  let site: FixtureSite;
  let launches = 0;

  before(async () => {
    site = await startFixtureSite();
    server = await startTestServer();
    server.services.browsers.onLaunch(() => {
      launches += 1;
    });
  });

  after(async () => {
    await server.close();
    await site.close();
  });

  test('registers its routes with honest metadata and provides the executor', () => {
    const routes = server.services.routes.listHttp().filter((route) => route.id.startsWith('bql.'));
    assert.deepEqual(routes.map((route) => route.id).sort(), [
      'bql.chrome',
      'bql.chromium',
      'bql.edge',
      'bql.reconnect',
      'bql.stealth',
    ]);
    for (const route of routes) {
      assert.equal(route.tag, 'Query language', route.id);
      assert.equal(route.method, 'POST', route.id);
      assert.equal(route.session, true, route.id);
      assert.equal(route.status, 'partial', route.id);
      assert.match(route.notes ?? '', /Subscriptions/, route.id);
      assert.ok(route.summary.length > 10, route.id);
      assert.deepEqual(at(route.bodySchema, 'required'), ['query'], route.id);
    }
    const paths = routes.flatMap((route) => route.paths);
    for (const path of ['/chromium/bql', '/chrome/bql', '/edge/bql', '/stealth/bql', '/bql']) {
      assert.ok(paths.includes(path), path);
    }
    assert.ok(paths.includes('/chromium/bql/reconnect/:id'));
    assert.equal(typeof server.services.bql?.run, 'function');
  });

  test('runs the steps of a mutation one after another, in the order they are written', async () => {
    const reply = await run(
      server,
      `mutation Order($one: String!, $two: String!, $three: String!) {
        a: goto(url: $one) { status }
        b: goto(url: $two) { status }
        c: goto(url: $three) { status }
        mark1: evaluate(content: "window.trail = 'x'") { value }
        mark2: evaluate(content: "window.trail += 'y'") { value }
        mark3: evaluate(content: "window.trail += 'z'") { value }
        trail: evaluate(content: "window.trail") { value }
        url { url }
      }`,
      {
        variables: {
          one: site.url('/page/1?order'),
          two: site.url('/page/2?order'),
          three: site.url('/page/3?order'),
        },
      },
    );
    assertNoErrors(reply);
    assert.deepEqual(Object.keys(reply.data as object), ['a', 'b', 'c', 'mark1', 'mark2', 'mark3', 'trail', 'url']);
    assert.equal(at(reply.data, 'trail', 'value'), 'xyz');
    assert.equal(at(reply.data, 'url', 'url'), site.url('/page/3?order'));
    const visited = site.requests.filter((request) => request.query === '?order').map((request) => request.path);
    assert.deepEqual(visited, ['/page/1', '/page/2', '/page/3']);
  });

  test('returns each step under its alias', async () => {
    const reply = await run(
      server,
      `mutation ($url: String!) {
        goto(url: $url) { code: status }
        first: title { title }
        second: title { name: title }
        where: url { address: url }
        __typename
      }`,
      { variables: { url: site.url('/') } },
    );
    assertNoErrors(reply);
    assert.deepEqual(reply.data, {
      goto: { code: 200 },
      first: { title: 'Fixture Home' },
      second: { name: 'Fixture Home' },
      where: { address: site.url('/') },
      __typename: 'Mutation',
    });
  });

  test('a failing step is null with its path in errors, and the steps after it still run', async () => {
    const reply = await run(
      server,
      `mutation ($url: String!) {
        goto(url: $url) { status }
        broken: click(selector: "#does-not-exist", timeout: 200) { time }
        after: title { title }
        if(selector: "h1") {
          inner: hover(selector: "#missing", timeout: 200) { time }
          still: url { url }
        }
        last: evaluate(content: "'reached'") { value }
      }`,
      { variables: { url: site.url('/') } },
    );
    assert.equal(at(reply.data, 'broken'), null);
    assert.equal(at(reply.data, 'after', 'title'), 'Fixture Home');
    assert.equal(at(reply.data, 'if', 'inner'), null);
    assert.equal(at(reply.data, 'if', 'still', 'url'), site.url('/'));
    assert.equal(at(reply.data, 'last', 'value'), 'reached');
    assert.equal(reply.errors.length, 2);

    const broken = errorAt(reply, 'broken');
    assert.match(broken.message, /#does-not-exist/);
    assert.match(broken.message, /200 ms/);
    assert.equal(broken.locations?.length, 1);
    assert.match(errorAt(reply, 'if', 'inner').message, /#missing/);
  });

  test('@export remembers a value and ${name} puts it into later string arguments', async () => {
    const reply = await run(
      server,
      `mutation ($url: String!) {
        goto(url: $url) { status @export(as: "code") }
        heading: text(selector: "h1") { text @export(as: "heading") }
        origin: evaluate(content: "location.origin") { value @export(as: "origin") }
        link: mapSelector(selector: "#plain-link") { target: attribute(name: "href") { value @export(as: "href") } }
        shout: evaluate(content: "'\${heading}'.toUpperCase()") { value }
        sum: evaluate(content: "\${code} + 1") { value }
        follow: goto(url: "\${origin}\${href}") { status url }
        missing: text(selector: "#nope", timeout: 200) { text @export(as: "lost") }
        lost: evaluate(content: "'\${lost}'") { value }
        untouched: evaluate(content: "\`\${1 + 1}\` + '\${never}'") { value }
        whole: title @export(as: "object") { title }
      }`,
      { variables: { url: site.url('/') } },
    );
    assert.equal(at(reply.data, 'shout', 'value'), 'HELLO FROM THE FIXTURE');
    assert.equal(at(reply.data, 'sum', 'value'), '201');
    assert.deepEqual(at(reply.data, 'follow'), { status: 200, url: site.url('/plain') });
    // A step that failed leaves its name known but empty; a name nobody exports is not a reference.
    assert.equal(at(reply.data, 'missing'), null);
    assert.equal(at(reply.data, 'lost', 'value'), 'undefined');
    assert.equal(at(reply.data, 'untouched', 'value'), '2${never}');
    assert.equal(at(reply.data, 'whole'), null);
    assert.match(errorAt(reply, 'whole').message, /@export/);
    assert.equal(reply.errors.length, 2);
  });

  test('if and ifnot run their nested steps only when the condition holds', async () => {
    const reply = await run(
      server,
      `mutation ($url: String!) {
        goto(url: $url, waitUntil: networkIdle) { status }
        yes: if(selector: "h1") { title { title } }
        no: if(selector: "#absent") { title { title } }
        unless: ifnot(selector: "#absent") { url { url } }
        skipped: ifnot(selector: "h1") { url { url } }
        seen: if(response: { url: "*/style.css", statuses: [200] }) { mark: evaluate(content: "'css'") { value } }
        unseen: if(response: { url: "*/style.css", statuses: [404] }) { mark: evaluate(content: "'x'") { value } }
        asked: if(request: { url: "*/script.js", method: GET }) { mark: evaluate(content: "'js'") { value } }
        wrongMethod: if(request: { url: "*/script.js", method: POST }) { mark: evaluate(content: "'x'") { value } }
        notAsked: ifnot(request: { url: "*/never.js" }) { mark: evaluate(content: "'none'") { value } }
        both: if(operator: and, selector: "h1", request: { url: "*/never.js" }) { title { title } }
        either: if(operator: or, selector: "#absent", request: { url: "*/script.js" }) { title { title } }
        nested: if(selector: "h1") { deeper: ifnot(selector: "#absent") { title { title } } }
        empty: if { title { title } }
      }`,
      { variables: { url: site.url('/') } },
    );
    assert.deepEqual(at(reply.data, 'yes'), { title: { title: 'Fixture Home' } });
    assert.equal(at(reply.data, 'no'), null);
    assert.deepEqual(at(reply.data, 'unless'), { url: { url: site.url('/') } });
    assert.equal(at(reply.data, 'skipped'), null);
    assert.equal(at(reply.data, 'seen', 'mark', 'value'), 'css');
    assert.equal(at(reply.data, 'unseen'), null);
    assert.equal(at(reply.data, 'asked', 'mark', 'value'), 'js');
    assert.equal(at(reply.data, 'wrongMethod'), null);
    assert.equal(at(reply.data, 'notAsked', 'mark', 'value'), 'none');
    assert.equal(at(reply.data, 'both'), null);
    assert.deepEqual(at(reply.data, 'either'), { title: { title: 'Fixture Home' } });
    assert.deepEqual(at(reply.data, 'nested'), { deeper: { title: { title: 'Fixture Home' } } });
    // A condition that does not hold is not an error; one that asks nothing is.
    assert.equal(reply.errors.length, 1);
    assert.match(errorAt(reply, 'empty').message, /selector, request or response/);
  });

  test('if(visible: true) wants the element inside the viewport', async () => {
    const reply = await run(
      server,
      `mutation ($url: String!) {
        goto(url: $url) { status }
        present: if(selector: "#bottom") { url { url } }
        before: if(selector: "#bottom", visible: true) { url { url } }
        scroll(selector: "#bottom") { y }
        after: if(selector: "#bottom", visible: true) { url { url } }
      }`,
      { variables: { url: site.url('/tall') } },
    );
    assertNoErrors(reply);
    assert.notEqual(at(reply.data, 'present'), null);
    assert.equal(at(reply.data, 'before'), null);
    assert.notEqual(at(reply.data, 'after'), null);
  });

  test('variables and operationName choose what runs', async () => {
    const document = `
      query Info { version }
      mutation Visit($url: String!, $wait: WaitUntilGoto = load, $selector: String = "h1") {
        goto(url: $url, waitUntil: $wait) { status }
        text(selector: $selector) { text }
      }
      mutation Other { title { title } }`;

    const visit = await run(server, document, {
      operationName: 'Visit',
      variables: { url: site.url('/page/2') },
    });
    assertNoErrors(visit);
    assert.deepEqual(visit.data, { goto: { status: 200 }, text: { text: 'Page 2' } });

    const info = await run(server, document, { operationName: 'Info' });
    assert.equal(at(info.data, 'version'), server.services.version);

    const unnamed = await post(server, document);
    assert.equal(unnamed.status, 400);
    assert.equal(code(unnamed), 'OPERATION_NOT_FOUND');

    const unknown = await post(server, document, { operationName: 'Nope' });
    assert.equal(unknown.status, 400);
    assert.equal(code(unknown), 'OPERATION_NOT_FOUND');

    const missing = await post(server, document, { operationName: 'Visit' });
    assert.equal(missing.status, 400);
    assert.equal(code(missing), 'BAD_VARIABLES');
    assert.match(missing.errors[0]?.message ?? '', /\$url/);

    const mistyped = await post(server, document, { operationName: 'Visit', variables: { url: 5 } });
    assert.equal(mistyped.status, 400);
    assert.equal(code(mistyped), 'BAD_VARIABLES');

    // Some clients send an empty string where they have nothing to send.
    const blank = await postRaw(server, JSON.stringify({ query: '{ version }', variables: '', operationName: '' }));
    assert.equal(blank.status, 200);
    assert.equal(at(blank.data, 'version'), server.services.version);
  });

  test('fragments, @skip and @include are honoured at the top level', async () => {
    const reply = await run(
      server,
      `mutation Parts($url: String!, $flag: Boolean!) {
        goto(url: $url) { status }
        ...Reading
        skipped: title @skip(if: $flag) { title }
        included: title @include(if: $flag) { title }
        ... on Mutation { where: url { url } }
      }
      fragment Reading on Mutation { heading: text(selector: "h1") { ...TextParts } }
      fragment TextParts on TextResponse { text }`,
      { variables: { url: site.url('/page/4'), flag: true } },
    );
    assertNoErrors(reply);
    assert.deepEqual(reply.data, {
      goto: { status: 200 },
      heading: { text: 'Page 4' },
      included: { title: 'Page 4' },
      where: { url: site.url('/page/4') },
    });
  });

  test('a syntax error is answered with status 400 in the GraphQL error form', async () => {
    const reply = await post(server, 'mutation { goto(url: "https://example.com") { status }');
    assert.equal(reply.status, 400);
    assert.match(reply.contentType, /^application\/json/);
    assert.equal(at(reply.body, 'data'), undefined);
    assert.equal(reply.errors.length, 1);
    assert.match(reply.errors[0]?.message ?? '', /^Syntax Error/);
    assert.equal(code(reply), 'GRAPHQL_PARSE_FAILED');
    assert.equal(reply.errors[0]?.locations?.length, 1);
  });

  test('an unknown field, argument or value is a validation error', async () => {
    const field = await post(server, 'mutation { teleport(to: "mars") { time } }');
    assert.equal(field.status, 400);
    assert.equal(code(field), 'GRAPHQL_VALIDATION_FAILED');
    assert.match(field.errors[0]?.message ?? '', /Cannot query field "teleport" on type "Mutation"/);

    const argument = await post(server, 'mutation { goto(url: "https://example.com", warp: 9) { status } }');
    assert.equal(argument.status, 400);
    assert.match(argument.errors[0]?.message ?? '', /Unknown argument "warp"/);

    const value = await post(server, 'mutation { goto(url: "https://example.com", waitUntil: someday) { status } }');
    assert.equal(value.status, 400);
    assert.equal(code(value), 'GRAPHQL_VALIDATION_FAILED');

    const leaf = await post(server, 'mutation { title }');
    assert.equal(leaf.status, 400);
    assert.equal(code(leaf), 'GRAPHQL_VALIDATION_FAILED');
  });

  test('a document over the size or step limit is refused with status 400', async () => {
    const launchesBefore = launches;

    const long = await post(server, `mutation { title { title } }${' '.repeat(MAX_DOCUMENT_CHARS)}`);
    assert.equal(long.status, 400);
    assert.equal(code(long), 'DOCUMENT_TOO_LARGE');
    assert.match(long.errors[0]?.message ?? '', new RegExp(String(MAX_DOCUMENT_CHARS)));

    const steps = Array.from({ length: MAX_STEPS + 1 }, (_, index) => `s${index}: url { url }`).join(' ');
    const many = await post(server, `mutation { ${steps} }`);
    assert.equal(many.status, 400);
    assert.equal(code(many), 'DOCUMENT_TOO_LARGE');
    assert.match(many.errors[0]?.message ?? '', new RegExp(String(MAX_STEPS)));

    const deep = `${'if(selector: "a") { '.repeat(14)}url { url }${' }'.repeat(14)}`;
    const nested = await post(server, `mutation { ${deep} }`);
    assert.equal(nested.status, 400);
    assert.equal(code(nested), 'DOCUMENT_TOO_LARGE');

    assert.equal(launches, launchesBefore, 'a refused document must not cost a browser');
  });

  test('a request without a usable document is answered with status 400 and an errors list', async () => {
    const cases: Array<[string, string]> = [
      ['{}', 'query'],
      ['{"query": 5}', 'query'],
      ['{"query": "   "}', 'query'],
      ['not json', 'JSON'],
      ['[1, 2]', 'JSON object'],
      ['{"query": "{ version }", "variables": [1]}', 'variables'],
      ['{"query": "{ version }", "operationName": 7}', 'operationName'],
    ];
    for (const [body, word] of cases) {
      const reply = await postRaw(server, body);
      assert.equal(reply.status, 400, body);
      assert.match(reply.contentType, /^application\/json/, body);
      assert.equal(code(reply), 'BAD_REQUEST', body);
      assert.ok(reply.errors[0]?.message.includes(word), `${body}: ${reply.errors[0]?.message}`);
      assert.equal(at(reply.body, 'data'), undefined, body);
    }
  });

  test('subscriptions are declared in the schema and refused when sent', async () => {
    const reply = await post(server, 'subscription { console { text } }');
    assert.equal(reply.status, 400);
    assert.equal(code(reply), 'SUBSCRIPTIONS_UNSUPPORTED');
    assert.match(reply.errors[0]?.message ?? '', /streaming/);
  });

  test('query parameters are checked before anything runs', async () => {
    const unknown = await post(server, '{ version }', { params: { surprise: '1' } });
    assert.equal(unknown.status, 400);
    assert.match(unknown.text, /surprise/);

    const consent = await post(server, '{ version }', { params: { blockConsentModals: 'true' } });
    assert.equal(consent.status, 400);
    assert.match(consent.text, /blockConsentModals/);

    const declined = await run(server, '{ version }', { params: { blockConsentModals: 'false' } });
    assert.equal(at(declined.data, 'version'), server.services.version);
  });

  test('queries that need no browser are answered without launching one', async () => {
    const launchesBefore = launches;
    const reply = await run(
      server,
      `{
        version
        capabilities
        __typename
        __schema {
          mutationType { fields { name } }
          subscriptionType { name }
          directives { name }
        }
      }`,
    );
    assertNoErrors(reply);
    assert.equal(at(reply.data, '__typename'), 'Query');
    const capabilities = list(reply.data, 'capabilities');
    for (const name of ['goto', 'click', 'if', 'ifnot', 'evaluate', 'reconnect']) {
      assert.ok(capabilities.includes(name), name);
    }
    for (const name of ['solve', 'proxy', 'loadSecret', 'verify']) {
      assert.ok(!capabilities.includes(name), name);
    }
    const fields = list(reply.data, '__schema', 'mutationType', 'fields').map((field) => at(field, 'name'));
    assert.ok(fields.includes('goto') && fields.includes('solve'));
    assert.equal(at(reply.data, '__schema', 'subscriptionType', 'name'), 'Subscription');
    assert.ok(list(reply.data, '__schema', 'directives').some((directive) => at(directive, 'name') === 'export'));
    assert.equal(launches, launchesBefore);

    const browser = await run(server, '{ browser }');
    assertNoErrors(browser);
    assert.match(text(browser.data, 'browser'), /Chrome\/\d+/);
    assert.equal(launches, launchesBefore + 1);
  });

  test('caller-supplied JavaScript runs in the page and never in the server process', async () => {
    const reply = await run(
      server,
      `mutation ($url: String!) {
        goto(url: $url) { status }
        where: evaluate(content: "typeof process + ':' + typeof require + ':' + typeof window") { value }
        mark: evaluate(content: "globalThis.__bqlEvaluate = 'yes'") { value }
        viaSelector: querySelector(selector: "(globalThis.__bqlSelector = 'yes', document.body)") { localName }
        viaWait: waitForFunction(fn: "() => { globalThis.__bqlWait = 'yes'; return true; }") { time }
        inPage: evaluate(content: "[globalThis.__bqlEvaluate, globalThis.__bqlSelector, globalThis.__bqlWait].join()") { value }
      }`,
      { variables: { url: site.url('/') } },
    );
    assertNoErrors(reply);
    assert.equal(at(reply.data, 'where', 'value'), 'undefined:undefined:object');
    assert.equal(at(reply.data, 'viaSelector', 'localName'), 'body');
    assert.equal(at(reply.data, 'inPage', 'value'), 'yes,yes,yes');
    const here = globalThis as Record<string, unknown>;
    assert.equal(here.__bqlEvaluate, undefined);
    assert.equal(here.__bqlSelector, undefined);
    assert.equal(here.__bqlWait, undefined);
  });

  test('navigation to a refused scheme is a field error', async () => {
    const reply = await run(
      server,
      `mutation {
        script: goto(url: "javascript:alert(1)") { status }
        file: goto(url: "file:///etc/hosts") { status }
        relative: goto(url: "/page/1") { status }
        after: url { url }
      }`,
    );
    assert.deepEqual(reply.data, { script: null, file: null, relative: null, after: { url: 'about:blank' } });
    assert.match(errorAt(reply, 'script').message, /javascript/);
    assert.match(errorAt(reply, 'file').message, /file/);
    assert.match(errorAt(reply, 'relative').message, /absolute URL/);
  });

  test('the session time limit ends a run with status 408 and closes its browser', async () => {
    const started = Date.now();
    const reply = await post(server, 'mutation { waitForTimeout(time: 60000) { time } title { title } }', {
      params: { timeout: '1500' },
    });
    assert.equal(reply.status, 408);
    assert.ok(Date.now() - started < 20_000, 'the limit must end the request promptly');
    await waitFor(() => server.services.browsers.list().length === 0, 20_000);
  });
});

describe('query language with the destination blocklist on', () => {
  let server: TestServer;
  let site: FixtureSite;

  before(async () => {
    site = await startFixtureSite();
    server = await startTestServer({ DISABLE_BLOCKLIST: 'false' });
  });

  after(async () => {
    await server.close();
    await site.close();
  });

  test('a blocked navigation is a field error and the browser never contacts the destination', async () => {
    const reply = await run(
      server,
      `mutation ($url: String!) {
        blocked: goto(url: $url, timeout: 5000) { status }
        after: url { url }
        sneaky: evaluate(content: "fetch('${site.url('/json')}').then(() => 'reached', () => 'refused')") { value }
        script: evaluate(url: $url) { value }
        tag: addScriptTag(url: $url) { time }
        last: title { title }
      }`,
      { variables: { url: site.url('/') } },
    );
    assert.equal(at(reply.data, 'blocked'), null);
    assert.match(errorAt(reply, 'blocked').message, /loopback/);
    assert.equal(at(reply.data, 'after', 'url'), 'about:blank');
    assert.equal(at(reply.data, 'sneaky', 'value'), 'refused');
    assert.equal(at(reply.data, 'script'), null);
    assert.match(errorAt(reply, 'script').message, /loopback/);
    assert.equal(at(reply.data, 'tag'), null);
    assert.match(errorAt(reply, 'tag').message, /loopback/);
    assert.equal(at(reply.data, 'last', 'title'), '');
    assert.equal(reply.errors.length, 3);
    assert.deepEqual(site.requests, []);
  });

  test('a window the page opens on a blocked address is closed and nothing of it is returned', async () => {
    const reply = await run(
      server,
      `mutation {
        opened: evaluate(content: "window.open('${site.url('/page/1')}') !== null") { value }
        waitForTimeout(time: 800) { time }
        windows { url title }
        switchToWindow(url: "*/page/1", timeout: 300) { success error title url }
        title { title }
        text(timeout: 500) { text }
      }`,
    );
    assert.equal(at(reply.data, 'opened', 'value'), 'true');
    assert.equal(at(reply.data, 'switchToWindow', 'success'), false);
    assert.deepEqual(at(reply.data, 'title'), { title: '' });
    assert.doesNotMatch(reply.text, /Page 1|Content of page/);
    for (const window of list(reply.data, 'windows')) assert.notEqual(at(window, 'url'), site.url('/page/1'));
  });
});
