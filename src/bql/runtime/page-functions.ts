/**
 * Functions in this file are sent to the browser as source text and run inside the page. Each one
 * has to stand alone: no imports, no references to anything outside its own body.
 */

/**
 * Collects elements. Mode `auto` reads `input` as a CSS selector and returns null when it is not
 * valid CSS; `deep` also descends into open shadow roots; `value` tidies up whatever a caller's
 * own expression returned.
 */
export function pageFind(mode: string, input: unknown, visible: boolean, inViewport: boolean): Element[] | null {
  // Elements from another frame fail `instanceof Element`, so the node type is checked instead.
  const isElement = (value: unknown): value is Element =>
    typeof value === 'object' && value !== null && (value as Node).nodeType === 1;

  const shown = (element: Element): boolean => {
    if (!element.isConnected) return false;
    const view = element.ownerDocument.defaultView;
    if (!view) return false;
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = view.getComputedStyle(element);
    if (style.visibility === 'hidden' || style.visibility === 'collapse' || style.display === 'none') return false;
    if (!inViewport) return true;
    return rect.bottom > 0 && rect.right > 0 && rect.top < view.innerHeight && rect.left < view.innerWidth;
  };

  let found: Element[];
  if (mode === 'value') {
    if (isElement(input)) found = [input];
    else if (typeof input === 'object' && input !== null && Symbol.iterator in input) {
      found = Array.from(input as Iterable<unknown>).filter(isElement);
    } else found = [];
  } else if (mode === 'deep') {
    const selector = String(input);
    found = [];
    const visit = (root: Document | ShadowRoot): void => {
      for (const element of root.querySelectorAll(selector)) found.push(element);
      for (const element of root.querySelectorAll('*')) {
        if (element.shadowRoot) visit(element.shadowRoot);
      }
    };
    visit(document);
  } else {
    try {
      found = Array.from(document.querySelectorAll(String(input)));
    } catch (error) {
      if (error instanceof DOMException && error.name === 'SyntaxError') return null;
      throw error;
    }
  }
  return visible || inViewport ? found.filter(shown) : found;
}

/**
 * Splits the text after the `<` of a deep selector into an optional frame URL pattern and the CSS
 * selector. The first word is a pattern only when it is not CSS itself and looks like part of a URL.
 */
export function pageSplitDeep(rest: string): { pattern: string | null; css: string } {
  const text = rest.trim();
  let depth = 0;
  let quote = '';
  let cut = -1;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] ?? '';
    if (quote !== '') {
      if (char === '\\') index += 1;
      else if (char === quote) quote = '';
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === '[' || char === '(') depth += 1;
    else if (char === ']' || char === ')') depth -= 1;
    else if (depth <= 0 && /\s/.test(char)) {
      cut = index;
      break;
    }
  }
  if (cut === -1) return { pattern: null, css: text };
  const head = text.slice(0, cut);
  const tail = text.slice(cut).trim();
  if (tail === '' || !/[*/]/.test(head)) return { pattern: null, css: text };
  try {
    document.createDocumentFragment().querySelector(head);
    return { pattern: null, css: text };
  } catch {
    return { pattern: head, css: tail };
  }
}

/** Reads the requested properties of the first `limit` elements. `want` null means all of them. */
export function pageDescribe(
  elements: Element[],
  want: string[] | null,
  limit: number,
): Array<Record<string, unknown>> {
  const has = (name: string): boolean => want === null || want.includes(name);
  return elements.slice(0, limit).map((element) => {
    const out: Record<string, unknown> = {};
    if (has('id')) out.id = element.id;
    if (has('className')) out.className = element.getAttribute('class') ?? '';
    if (has('class')) out.class = Array.from(element.classList);
    if (has('localName')) out.localName = element.localName;
    if (has('childElementCount')) out.childElementCount = element.childElementCount;
    if (has('innerHTML')) out.innerHTML = element.innerHTML;
    if (has('outerHTML')) out.outerHTML = element.outerHTML;
    if (has('innerText')) {
      const text = (element as HTMLElement).innerText;
      out.innerText = typeof text === 'string' ? text : (element.textContent ?? '');
    }
    if (has('attribute')) {
      const attributes: Record<string, string> = {};
      for (const attribute of Array.from(element.attributes)) attributes[attribute.name] = attribute.value;
      out.attributes = attributes;
    }
    return out;
  });
}

/** Elements inside `elements[index]` that match a CSS selector. */
export function pageFindWithin(elements: Element[], index: number, selector: string): Element[] {
  const parent = elements[index];
  return parent ? Array.from(parent.querySelectorAll(selector)) : [];
}

export interface SerializeOptions {
  output: 'html' | 'text';
  /** CSS selectors whose matches are dropped. */
  drop: string[];
  dropComments: boolean;
  /** `all` strips every attribute; `allow` keeps only `attributes`; `deny` removes only them. */
  attributeMode: 'keep' | 'all' | 'allow' | 'deny';
  attributes: string[];
  /** Sources of patterns cut from the result. */
  regexes: string[];
  rewrite: { baseURL: string; resources: Array<{ url: string; path: string }> } | null;
  /** Make link and image addresses absolute. */
  absoluteLinks: boolean;
  /** With no element given: serialize the body instead of the whole document. */
  bodyOnly: boolean;
}

/**
 * Returns the markup or text of an element, or of the document when `element` is null. Any change
 * is made on a detached copy; the page itself is never touched.
 */
export function pageSerialize(element: Element | null, options: SerializeOptions): string {
  const whole = element === null && !options.bodyOnly;
  const root: Element = element ?? (options.bodyOnly ? document.body : null) ?? document.documentElement;
  const structural =
    options.drop.length > 0 ||
    options.dropComments ||
    options.attributeMode !== 'keep' ||
    options.rewrite !== null ||
    options.absoluteLinks;

  const cut = (text: string): string => {
    let result = text;
    for (const source of options.regexes) {
      let pattern: RegExp;
      try {
        pattern = new RegExp(source, 'g');
      } catch {
        throw new Error(`"${source}" is not a valid regular expression.`);
      }
      result = result.replace(pattern, '');
    }
    return result;
  };

  const doctype = (): string => {
    const type = document.doctype;
    return whole && type ? `<!DOCTYPE ${type.name}>` : '';
  };

  if (!structural) {
    if (options.output === 'html') return cut(doctype() + root.outerHTML);
    const text = (root as HTMLElement).innerText;
    return cut(typeof text === 'string' ? text : (root.textContent ?? ''));
  }

  const copy = root.cloneNode(true) as Element;
  // A detached copy has no layout, so its text would include script and style source.
  const drop = options.output === 'text' ? [...options.drop, 'script', 'style', 'noscript', 'template'] : options.drop;
  for (const selector of drop) {
    let matches: Element[];
    try {
      matches = Array.from(copy.querySelectorAll(selector));
    } catch {
      throw new Error(`"${selector}" is not a valid CSS selector.`);
    }
    for (const match of matches) match.remove();
  }
  if (options.dropComments) {
    const walker = document.createTreeWalker(copy, NodeFilter.SHOW_COMMENT);
    const comments: Node[] = [];
    while (walker.nextNode()) comments.push(walker.currentNode);
    for (const comment of comments) comment.parentNode?.removeChild(comment);
  }

  const all = [copy, ...Array.from(copy.querySelectorAll('*'))];
  if (options.attributeMode !== 'keep') {
    const listed = new Set(options.attributes.map((name) => name.toLowerCase()));
    for (const node of all) {
      for (const attribute of Array.from(node.attributes)) {
        const isListed = listed.has(attribute.name.toLowerCase());
        const remove = options.attributeMode === 'all' || (options.attributeMode === 'allow' ? !isListed : isListed);
        if (remove) node.removeAttribute(attribute.name);
      }
    }
  }

  const absolute = (value: string, base: string): string | null => {
    try {
      return new URL(value, base).href;
    } catch {
      return null;
    }
  };

  if (options.rewrite) {
    const { baseURL } = options.rewrite;
    const paths = new Map<string, string>();
    for (const resource of options.rewrite.resources)
      paths.set(absolute(resource.url, baseURL) ?? resource.url, resource.path);
    const swap = (value: string): string => paths.get(absolute(value, baseURL) ?? value) ?? value;
    for (const node of all) {
      for (const name of ['src', 'href', 'poster', 'data']) {
        const value = node.getAttribute(name);
        if (value !== null) node.setAttribute(name, swap(value.trim()));
      }
      const srcset = node.getAttribute('srcset');
      if (srcset !== null) {
        const candidates = srcset.split(',').map((candidate) => {
          const [address = '', ...descriptors] = candidate.trim().split(/\s+/);
          return [swap(address), ...descriptors].join(' ');
        });
        node.setAttribute('srcset', candidates.join(', '));
      }
    }
  }

  if (options.absoluteLinks) {
    for (const node of all) {
      for (const name of ['href', 'src']) {
        const value = node.getAttribute(name);
        if (value === null) continue;
        const resolved = absolute(value, document.baseURI);
        if (resolved !== null) node.setAttribute(name, resolved);
      }
    }
  }

  if (options.output === 'html') return cut(doctype() + copy.outerHTML);
  const text = (copy.textContent ?? '')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return cut(text);
}

export interface ElementState {
  tag: string;
  type: string;
  checked: boolean | null;
  disabled: boolean;
}

export function pageElementState(element: Element): ElementState {
  const input = element as HTMLInputElement;
  return {
    tag: element.localName,
    type: typeof input.type === 'string' ? input.type : '',
    checked: typeof input.checked === 'boolean' ? input.checked : null,
    disabled: input.disabled === true || element.getAttribute('aria-disabled') === 'true',
  };
}

/** Resolves once every image of the document has loaded or failed, or when the time is up. */
export function pageWaitForImages(timeoutMs: number): Promise<void> {
  const pending = Array.from(document.images).filter((image) => !image.complete);
  if (pending.length === 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let left = pending.length;
    const done = (): void => {
      left -= 1;
      if (left <= 0) resolve();
    };
    for (const image of pending) {
      image.addEventListener('load', done, { once: true });
      image.addEventListener('error', done, { once: true });
    }
    setTimeout(resolve, timeoutMs);
  });
}

export function pageScrollPosition(): { x: number; y: number } {
  return { x: window.scrollX, y: window.scrollY };
}

export function pageScrollTo(x: number | null, y: number | null): { x: number; y: number } {
  window.scrollTo(x ?? window.scrollX, y ?? window.scrollY);
  return { x: window.scrollX, y: window.scrollY };
}

/** Walks down the page one viewport at a time so content that loads on scroll gets a chance to. */
export async function pageScrollThrough(
  maxSteps: number,
  pauseMs: number,
  timeoutMs: number,
): Promise<{ x: number; y: number }> {
  const endsAt = Date.now() + timeoutMs;
  const scroller = document.scrollingElement ?? document.documentElement;
  for (let step = 0; step < maxSteps && Date.now() < endsAt; step += 1) {
    window.scrollBy(0, Math.max(100, window.innerHeight));
    await new Promise((resolve) => setTimeout(resolve, pauseMs));
    // Measured after the pause, so content the scroll brought in pushes the bottom further away.
    if (window.scrollY >= scroller.scrollHeight - window.innerHeight - 1) break;
  }
  return { x: window.scrollX, y: window.scrollY };
}

export interface EventWatch {
  fired: boolean;
  notify: (() => void) | null;
}

/** Starts listening for a DOM event on the window and the document. */
export function pageWatchEvent(name: string): EventWatch {
  const watch: EventWatch = { fired: false, notify: null };
  const onEvent = (): void => {
    watch.fired = true;
    watch.notify?.();
    window.removeEventListener(name, onEvent, true);
    document.removeEventListener(name, onEvent, true);
  };
  window.addEventListener(name, onEvent, true);
  document.addEventListener(name, onEvent, true);
  return watch;
}

export function pageAwaitEvent(watch: EventWatch): Promise<void> {
  if (watch.fired) return Promise.resolve();
  return new Promise<void>((resolve) => {
    watch.notify = resolve;
  });
}

export function pageContentSize(): { width: number; height: number } {
  const root = document.documentElement;
  const body = document.body;
  return {
    width: Math.max(root.scrollWidth, body ? body.scrollWidth : 0, root.clientWidth),
    height: Math.max(root.scrollHeight, body ? body.scrollHeight : 0, root.clientHeight),
  };
}
