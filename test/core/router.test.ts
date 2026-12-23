import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { RouteRegistry, type HttpRoute } from '../../src/core/router.ts';
import { BadRequest } from '../../src/errors.ts';

function route(id: string, method: HttpRoute['method'], paths: string[]): HttpRoute {
  return { id, method, paths, summary: id, tag: 'test', status: 'stable', handler: async () => undefined };
}

describe('route registry', () => {
  test('matches exact paths, parameters and trailing wildcards', () => {
    const registry = new RouteRegistry();
    registry.addHttp(route('a', 'GET', ['/metrics', '/metrics/total']));
    registry.addHttp(route('b', 'GET', ['/kill/:id']));
    registry.addHttp(route('c', 'DELETE', ['/session/*']));
    registry.addHttp(route('d', 'POST', ['/chromium/content', '/content']));

    assert.equal(registry.matchHttp('GET', '/metrics/total')?.route.id, 'a');
    assert.equal(registry.matchHttp('GET', '/metrics/')?.route.id, 'a');
    assert.deepEqual(registry.matchHttp('GET', '/kill/abc-1')?.params, { id: 'abc-1' });
    assert.equal(registry.matchHttp('GET', '/kill/a/b'), null);
    assert.equal(registry.matchHttp('GET', '/kill/'), null);
    assert.deepEqual(registry.matchHttp('DELETE', '/session/x/y')?.params, { wildcard: 'x/y' });
    assert.equal(registry.matchHttp('GET', '/session/x'), null);
    assert.equal(registry.matchHttp('POST', '/content')?.route.id, 'd');
    assert.equal(registry.matchHttp('GET', '/content'), null);
    assert.equal(registry.matchHttp('GET', '/nope'), null);
  });

  test('decodes parameters and refuses broken encodings', () => {
    const registry = new RouteRegistry();
    registry.addHttp(route('a', 'GET', ['/item/:name']));
    assert.deepEqual(registry.matchHttp('GET', '/item/a%20b')?.params, { name: 'a b' });
    assert.throws(() => registry.matchHttp('GET', '/item/%E0%A4%A'), BadRequest);
  });

  test('refuses duplicate ids and duplicate exact paths', () => {
    const registry = new RouteRegistry();
    registry.addHttp(route('a', 'GET', ['/x']));
    assert.throws(() => registry.addHttp(route('a', 'GET', ['/y'])), /Duplicate route id/);
    assert.throws(() => registry.addHttp(route('b', 'GET', ['/x'])), /Duplicate route/);
    registry.addHttp(route('c', 'POST', ['/x']));
    assert.equal(registry.listHttp().length, 2);
  });

  test('keeps WebSocket routes separate from HTTP routes', () => {
    const registry = new RouteRegistry();
    registry.addWs({
      id: 'ws',
      paths: ['/', '/devtools/page/:id'],
      summary: 'ws',
      tag: 't',
      status: 'stable',
      handler: async () => undefined,
    });
    assert.equal(registry.matchWs('/')?.route.id, 'ws');
    assert.deepEqual(registry.matchWs('/devtools/page/ABC')?.params, { id: 'ABC' });
    assert.equal(registry.matchHttp('GET', '/'), null);
  });
});
