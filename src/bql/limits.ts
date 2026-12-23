/** Largest accepted `query` text, in characters. */
export const MAX_DOCUMENT_CHARS = 200_000;
/** Largest number of lexical tokens the parser will read before giving up. */
export const MAX_DOCUMENT_TOKENS = 40_000;
/** Steps a single request may run, counting the ones nested in `if` / `ifnot`. */
export const MAX_STEPS = 500;
/** How deep a selection may nest (`mapSelector` inside `mapSelector`, fragments included). */
export const MAX_SELECTION_DEPTH = 12;
/** How deep `if` / `ifnot` may nest inside each other. */
export const MAX_CONDITION_DEPTH = 8;

/** Used by every wait that is not given its own `timeout`, until `preferences` changes it. */
export const DEFAULT_TIMEOUT_MS = 30_000;
/** No single step may ask to wait longer than this, whatever the session limit is. */
export const MAX_TIMEOUT_MS = 30 * 60_000;
/** Added to a step's own time limit before the engine gives up on the step altogether. */
export const STEP_GRACE_MS = 5_000;
/** Longest time `reconnect` may keep a browser alive. */
export const MAX_RECONNECT_MS = 24 * 60 * 60_000;

/** Elements one selector step may return. */
export const MAX_ELEMENTS = 5000;
/** Requests remembered per run for `request`, `response`, `if` and the `waitFor*` steps. */
export const MAX_NETWORK_ENTRIES = 2000;
/** Entries one `request` or `response` step may return. */
export const MAX_NETWORK_RESULTS = 500;
/** Response bodies returned by one `response` step, in total bytes. */
export const MAX_RESPONSE_BODY_BYTES = 16 * 1024 * 1024;
/** `reject` and `fulfill` rules one run may hold. */
export const MAX_REQUEST_RULES = 100;
/** Values `@export` may hold, and the size of each. */
export const MAX_EXPORTS = 200;
export const MAX_EXPORT_CHARS = 1_000_000;
/** HTML handed to the Markdown converter, which runs in the server process. */
export const MAX_MARKDOWN_HTML_CHARS = 2_000_000;
/** Script fetched for `evaluate(url:)`. */
export const MAX_SCRIPT_BYTES = 5 * 1024 * 1024;
/** Characters one `type` step may send. */
export const MAX_TYPE_CHARS = 100_000;
/** Scroll steps `scroll(throughPage: true)` may take. */
export const MAX_SCROLL_STEPS = 400;
