'use strict';

(() => {
  const sections = document.getElementById('sections');
  const state = document.getElementById('state');
  const filter = document.getElementById('filter');
  const statusBoxes = [...document.querySelectorAll('input[name="status"]')];
  const token = new URLSearchParams(location.search).get('token');
  const specUrl = token ? `/openapi.json?token=${encodeURIComponent(token)}` : '/openapi.json';
  document.getElementById('spec-link').href = specUrl;

  /** Builds an element from text only, so nothing from the document is ever parsed as HTML. */
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  const STATUS_LABEL = { stable: 'stable', partial: 'partial', unsupported: 'not provided' };

  function entry({ method, paths, summary, status, notes, schema, session, auth }) {
    const details = el('details', 'route');
    details.dataset.status = status;
    details.dataset.search = `${method} ${paths.join(' ')} ${summary}`.toLowerCase();

    const head = el('summary');
    head.append(el('span', method === 'WS' ? 'method ws' : 'method', method));
    const path = el('span', 'path', paths[0]);
    path.append(el('small', '', summary));
    head.append(path, el('span', `badge ${status}`, STATUS_LABEL[status] ?? status));
    details.append(head);

    const body = el('div', 'detail');
    if (notes) body.append(el('p', '', notes));
    const facts = [];
    if (session) facts.push('Counts against the concurrency limit and the session time limit.');
    if (auth === false) facts.push('Does not need the API token.');
    if (facts.length > 0) body.append(el('p', 'muted', facts.join(' ')));
    if (paths.length > 1) {
      body.append(el('p', 'muted', 'Also available at:'));
      const list = el('ul');
      for (const other of paths.slice(1)) list.append(el('li', '', other));
      body.append(list);
    }
    if (schema) {
      body.append(el('p', 'muted', 'Request body (JSON Schema):'));
      body.append(el('pre', '', JSON.stringify(schema, null, 2)));
    }
    if (body.childElementCount === 0) body.append(el('p', 'muted', 'No further details.'));
    details.append(body);
    return details;
  }

  function collect(spec) {
    const byId = new Map();
    for (const [path, operations] of Object.entries(spec.paths ?? {})) {
      for (const [method, operation] of Object.entries(operations)) {
        const id = String(operation.operationId ?? `${method} ${path}`).replace(/\.\d+$/, '');
        const key = `${method} ${id}`;
        const existing = byId.get(key);
        if (existing) {
          existing.paths.push(path);
          continue;
        }
        byId.set(key, {
          method: method.toUpperCase(),
          paths: [path],
          summary: operation.summary ?? '',
          status: operation['x-status'] ?? 'stable',
          notes: operation.description ?? '',
          tag: operation.tags?.[0] ?? 'Other',
          schema: operation.requestBody?.content?.['application/json']?.schema ?? null,
          session: operation['x-session'] === true,
          auth: Array.isArray(operation.security) && operation.security.length === 0 ? false : true,
        });
      }
    }
    const routes = [...byId.values()];
    for (const route of spec['x-websocket-routes'] ?? []) {
      routes.push({
        method: 'WS',
        paths: route.paths,
        summary: route.summary ?? '',
        status: route['x-status'] ?? 'stable',
        notes: route.description ?? '',
        tag: route.tags?.[0] ?? 'WebSocket',
        schema: null,
        session: route['x-session'] === true,
        auth: route.auth,
      });
    }
    return routes;
  }

  function render(spec) {
    document.getElementById('version').textContent = spec.info?.version ? `v${spec.info.version}` : '';
    const groups = new Map();
    for (const route of collect(spec)) {
      if (!groups.has(route.tag)) groups.set(route.tag, []);
      groups.get(route.tag).push(route);
    }
    sections.replaceChildren();
    for (const [tag, routes] of groups) {
      const section = el('section');
      section.append(el('h2', '', tag));
      routes.sort((a, b) => a.paths[0].localeCompare(b.paths[0]) || a.method.localeCompare(b.method));
      for (const route of routes) section.append(entry(route));
      sections.append(section);
    }
    const extensions = spec['x-protocol-extensions'] ?? [];
    if (extensions.length > 0) {
      const section = el('section');
      section.append(el('h2', '', 'Protocol extension commands'));
      section.append(
        el(
          'p',
          'muted',
          'Send these over a DevTools-protocol connection, prefixed with "Tabdock." (or "Browserless.").',
        ),
      );
      const list = el('ul');
      for (const name of extensions) list.append(el('li', '', name));
      section.append(list);
      sections.append(section);
    }
    applyFilter();
  }

  function applyFilter() {
    const query = filter.value.trim().toLowerCase();
    const allowed = new Set(statusBoxes.filter((box) => box.checked).map((box) => box.value));
    let shown = 0;
    for (const route of sections.querySelectorAll('.route')) {
      const visible = allowed.has(route.dataset.status) && (query === '' || route.dataset.search.includes(query));
      route.hidden = !visible;
      if (visible) shown += 1;
    }
    for (const section of sections.querySelectorAll('section')) {
      const routes = section.querySelectorAll('.route');
      section.hidden = routes.length > 0 && [...routes].every((route) => route.hidden);
    }
    state.textContent = `${shown} route${shown === 1 ? '' : 's'} shown.`;
  }

  filter.addEventListener('input', applyFilter);
  for (const box of statusBoxes) box.addEventListener('change', applyFilter);

  fetch(specUrl)
    .then((response) => {
      if (response.status === 401) throw new Error('This server needs its API token: open /docs?token=YOUR_TOKEN.');
      if (!response.ok) throw new Error(`The route list could not be loaded (HTTP ${response.status}).`);
      return response.json();
    })
    .then(render)
    .catch((error) => {
      state.textContent = error.message;
    });
})();
