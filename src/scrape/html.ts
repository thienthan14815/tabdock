import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import TurndownService from 'turndown';
import { BadRequest } from '../errors.ts';
import { LIMITS } from './limits.ts';
import { parseHttpUrl } from './urls.ts';

export interface PageMetadata {
  title: string | null;
  description: string | null;
  language: string | null;
}

export interface PageLink {
  url: string;
  /** Visible text of the anchor, when it has any. */
  text: string | null;
  /** The anchor's `title` attribute, when it has one. */
  hint: string | null;
}

export interface ContentOptions {
  /** Keep the article body, or drop navigation, footers and sidebars when no article is found. */
  onlyMainContent: boolean;
  /** CSS selectors: when given, only matching elements are kept. */
  includeTags: readonly string[];
  /** CSS selectors of elements to drop. */
  excludeTags: readonly string[];
  /** Drop script, style, noscript and template elements from the HTML output. */
  stripNonContentTags: boolean;
  /** Drop images whose source is an inline base64 data URI. */
  removeBase64Images: boolean;
}

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const DOCUMENT_NODE = 9;
const FRAGMENT_NODE = 11;
/** Elements one include selector list may keep; more than this is not a selection any more. */
const MAX_INCLUDED_ELEMENTS = 2000;

/** An article shorter than this is more likely a mis-detection than the page's real content. */
const MIN_ARTICLE_CHARS = 500;
const READABILITY_MAX_ELEMENTS = 20_000;
/** Below this much visible text, a page that runs scripts is assumed to build itself in the browser. */
const THIN_TEXT_CHARS = 200;

const NON_CONTENT_SELECTOR = 'script, style, noscript, template';
const BOILERPLATE_SELECTOR = 'nav, footer, aside, [role="navigation"]';
const APP_ROOT_SELECTOR = '#root, #app, #__next, #__nuxt, [data-reactroot], [ng-app], [ng-version]';
const SKIPPED_SCHEMES = /^(?:javascript|mailto|tel|data|blob|about|sms):/i;

const SKIPPED_TEXT_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'TITLE', 'SVG']);
const BLOCK_TAGS = new Set([
  'ADDRESS',
  'ARTICLE',
  'ASIDE',
  'BLOCKQUOTE',
  'BODY',
  'DD',
  'DETAILS',
  'DIV',
  'DL',
  'DT',
  'FIELDSET',
  'FIGCAPTION',
  'FIGURE',
  'FOOTER',
  'FORM',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HEADER',
  'HR',
  'HTML',
  'LI',
  'MAIN',
  'NAV',
  'OL',
  'P',
  'PRE',
  'SECTION',
  'TABLE',
  'TR',
  'UL',
]);
const CELL_TAGS = new Set(['TD', 'TH']);

/**
 * Parses HTML into a document. The parser does not add the implied `<html>` and `<body>` elements,
 * so fragments are wrapped first; everything else here relies on that structure being present.
 */
export function parseDocument(html: string): Document {
  const wrap = (source: string): string => `<!doctype html><html><head></head><body>${source}</body></html>`;
  const document = parseHTML(/<html[\s>]/i.test(html) ? html : wrap(html)).document;
  return document.documentElement ? document : parseHTML(wrap('')).document;
}

function contentRoot(document: Document): Element {
  return document.querySelector('body') ?? document.documentElement;
}

function clip(value: string | null | undefined, max: number = LIMITS.metadataTextMax): string | null {
  const text = (value ?? '').replace(/\s+/g, ' ').trim();
  return text === '' ? null : text.slice(0, max);
}

export function metadataOf(document: Document): PageMetadata {
  const meta = (selector: string): string | null => clip(document.querySelector(selector)?.getAttribute('content'));
  return {
    title: clip(document.querySelector('title')?.textContent) ?? meta('meta[property="og:title"]'),
    description: meta('meta[name="description" i]') ?? meta('meta[property="og:description"]'),
    language: clip(document.documentElement.getAttribute('lang'), 35) ?? meta('meta[http-equiv="content-language" i]'),
  };
}

/** The URL relative references resolve against: the page URL, adjusted by a `<base href>`. */
function baseOf(document: Document, pageUrl: string): string {
  const href = document.querySelector('base[href]')?.getAttribute('href');
  return (href ? parseHttpUrl(href, pageUrl)?.href : null) ?? pageUrl;
}

/** Every distinct http(s) link target on the page, in document order, without fragments. */
export function linksOf(document: Document, pageUrl: string): PageLink[] {
  const base = baseOf(document, pageUrl);
  const seen = new Set<string>();
  const links: PageLink[] = [];
  for (const anchor of document.querySelectorAll('a[href], area[href]')) {
    if (links.length >= LIMITS.maxLinksPerPage) break;
    const href = (anchor.getAttribute('href') ?? '').trim();
    if (href === '' || href.startsWith('#') || SKIPPED_SCHEMES.test(href)) continue;
    const url = parseHttpUrl(href, base);
    if (!url) continue;
    url.hash = '';
    if (seen.has(url.href)) continue;
    seen.add(url.href);
    links.push({ url: url.href, text: clip(anchor.textContent, 300), hint: clip(anchor.getAttribute('title'), 300) });
  }
  return links;
}

/** Every distinct http(s) image source on the page, `srcset` candidates included. */
export function imagesOf(document: Document, pageUrl: string): string[] {
  const base = baseOf(document, pageUrl);
  const seen = new Set<string>();
  const add = (reference: string | undefined): void => {
    const value = (reference ?? '').trim();
    if (value === '' || SKIPPED_SCHEMES.test(value) || seen.size >= LIMITS.maxLinksPerPage) return;
    const url = parseHttpUrl(value, base);
    if (url) seen.add(url.href);
  };
  for (const image of document.querySelectorAll('img, picture source')) {
    add(image.getAttribute('src') ?? undefined);
    for (const candidate of (image.getAttribute('srcset') ?? '').split(',')) add(candidate.trim().split(/\s+/)[0]);
  }
  return [...seen];
}

/** Visible text with block elements on their own lines. Walks without recursion: pages can nest deeply. */
export function textOf(root: Node): string {
  const parts: string[] = [];
  const stack: Array<{ node: Node; leaving: boolean }> = [{ node: root, leaving: false }];
  let preformatted = 0;
  for (let entry = stack.pop(); entry; entry = stack.pop()) {
    const { node, leaving } = entry;
    if (node.nodeType === TEXT_NODE) {
      // Line breaks in the source are only white space, except inside preformatted text.
      const text = node.textContent ?? '';
      parts.push(preformatted > 0 ? text : text.replace(/\s+/g, ' '));
      continue;
    }
    // Comments, doctypes and processing instructions carry no visible text.
    if (node.nodeType !== ELEMENT_NODE && node.nodeType !== DOCUMENT_NODE && node.nodeType !== FRAGMENT_NODE) continue;
    const tag = node.nodeType === ELEMENT_NODE ? (node as Element).tagName.toUpperCase() : '';
    if (leaving) {
      if (tag === 'PRE') preformatted -= 1;
      parts.push(CELL_TAGS.has(tag) ? ' ' : '\n');
      continue;
    }
    if (SKIPPED_TEXT_TAGS.has(tag)) continue;
    if (tag === 'BR') {
      parts.push('\n');
      continue;
    }
    if (tag === 'PRE') preformatted += 1;
    if (BLOCK_TAGS.has(tag)) parts.push('\n');
    if (BLOCK_TAGS.has(tag) || CELL_TAGS.has(tag)) stack.push({ node, leaving: true });
    const children = node.childNodes;
    for (let index = children.length - 1; index >= 0; index -= 1) {
      const child = children[index];
      if (child) stack.push({ node: child, leaving: false });
    }
  }
  return parts
    .join('')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function runsScripts(document: Document): boolean {
  for (const script of document.querySelectorAll('script')) {
    const type = (script.getAttribute('type') ?? '').trim().toLowerCase();
    if (type === '' || type === 'module' || type.includes('javascript')) return true;
  }
  return false;
}

/**
 * Guesses whether the HTML a plain request returned is only a shell that needs a browser to fill
 * in: it redirects itself, has almost no text while running scripts, or has an empty application root.
 */
export function looksUnrendered(document: Document): boolean {
  if (document.querySelector('meta[http-equiv="refresh" i]')) return true;
  if (!runsScripts(document)) return false;
  if (textOf(contentRoot(document)).length < THIN_TEXT_CHARS) return true;
  for (const root of document.querySelectorAll(APP_ROOT_SELECTOR)) {
    if (textOf(root) === '') return true;
  }
  return false;
}

function removeAll(scope: Document | Element, selector: string): void {
  for (const element of scope.querySelectorAll(selector)) element.remove();
}

function absolutize(document: Document, pageUrl: string): void {
  const base = baseOf(document, pageUrl);
  const rewrite = (selector: string, attribute: string): void => {
    for (const element of document.querySelectorAll(selector)) {
      const value = (element.getAttribute(attribute) ?? '').trim();
      if (value === '' || value.startsWith('#') || SKIPPED_SCHEMES.test(value)) continue;
      const url = parseHttpUrl(value, base);
      if (url) element.setAttribute(attribute, url.href);
    }
  };
  rewrite('a[href]', 'href');
  rewrite('img[src]', 'src');
}

/** The article body as its own document, or null when the page does not read like an article. */
function articleOf(document: Document): Document | null {
  let article: ReturnType<Readability['parse']>;
  try {
    // Readability rewrites the tree it is given, so it works on a copy.
    article = new Readability(document.cloneNode(true) as Document, {
      maxElemsToParse: READABILITY_MAX_ELEMENTS,
    }).parse();
  } catch {
    return null;
  }
  if (!article?.content || (article.length ?? 0) < MIN_ARTICLE_CHARS) return null;
  const result = parseDocument(article.content);
  // The extractor treats the headline as metadata and removes it from the body.
  if (article.title && !result.querySelector('h1')) {
    const heading = result.createElement('h1');
    heading.textContent = article.title;
    contentRoot(result).prepend(heading);
  }
  return result;
}

export interface CleanedContent {
  html: string;
  /** The element the HTML was taken from, for text extraction. */
  root: Element;
}

/**
 * Applies the content options to a parsed page and returns what is left. The document is modified
 * in place: read links, images and metadata from it before calling this.
 */
export function cleanContent(document: Document, pageUrl: string, options: ContentOptions): CleanedContent {
  absolutize(document, pageUrl);
  if (options.stripNonContentTags) removeAll(document, NON_CONTENT_SELECTOR);
  if (options.removeBase64Images) {
    for (const image of document.querySelectorAll('img[src^="data:"]')) {
      if ((image.getAttribute('src') ?? '').slice(0, 200).includes(';base64,')) image.remove();
    }
  }

  if (options.includeTags.length > 0) {
    const container = document.createElement('div');
    const kept: Element[] = [];
    for (const selector of options.includeTags) {
      for (const element of document.querySelectorAll(selector)) {
        if (kept.length >= MAX_INCLUDED_ELEMENTS) break;
        if (kept.some((other) => other === element || other.contains(element))) continue;
        kept.push(element);
      }
    }
    for (const element of kept) container.append(element.cloneNode(true));
    return { html: container.innerHTML, root: container };
  }

  for (const selector of options.excludeTags) removeAll(document, selector);

  if (options.onlyMainContent) {
    const article = articleOf(document);
    if (article) {
      const root = contentRoot(article);
      return { html: root.innerHTML, root };
    }
    removeAll(document, BOILERPLATE_SELECTOR);
    const root = contentRoot(document);
    return { html: root.innerHTML, root };
  }
  return { html: document.toString(), root: contentRoot(document) };
}

const turndown = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
  bulletListMarker: '-',
  hr: '---',
  emDelimiter: '*',
});
turndown.remove(['script', 'style', 'noscript', 'template']);

/** Converts cleaned HTML to Markdown. Throws on input the converter cannot walk, e.g. extreme nesting. */
export function toMarkdown(html: string): string {
  return turndown.turndown(html).trim();
}

const selectorProbe = parseDocument('<p></p>');

/** Answers 400 for a selector list the page parser would reject later, naming the offending entry. */
export function assertSelectors(selectors: readonly string[] | undefined, field: string): void {
  (selectors ?? []).forEach((selector, index) => {
    try {
      selectorProbe.querySelectorAll(selector);
    } catch {
      throw new BadRequest(`${field}[${index}] is not a CSS selector this server understands.`);
    }
  });
}
