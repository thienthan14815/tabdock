/*
 * Code runner for the function and download operations.
 *
 * This script is injected into a blank page of the browser that belongs to one request. It never
 * runs in the server process. It expects the browser build of puppeteer-core to have defined the
 * global `Puppeteer`, connects back to the server over the single-use address it is given, loads
 * the caller's code as an ES module and calls its default export with `{ page, context }`.
 *
 * The value it resolves with is a plain description of the outcome that the server checks again
 * before using: it comes from a page in which the caller's code has run.
 */
globalThis.__tabdockRunCode = async function runCode(input) {
  const failure = (stage, error) => {
    let name = 'Error';
    let message = '';
    try {
      if (error && typeof error.name === 'string') name = error.name;
      message = error && typeof error.message === 'string' ? error.message : String(error);
    } catch {
      message = 'The thrown value could not be described.';
    }
    return { ok: false, stage, name, message };
  };

  const toBase64 = (bytes) =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).slice(String(reader.result).indexOf(',') + 1));
      reader.onerror = () => reject(reader.error ?? new Error('The bytes could not be encoded.'));
      reader.readAsDataURL(new Blob([bytes]));
    });

  const describe = async (value) => {
    if (value === undefined) return { ok: true, kind: 'empty' };
    if (value instanceof Blob) return { ok: true, kind: 'bytes', base64: await toBase64(value) };
    if (ArrayBuffer.isView(value) || Object.prototype.toString.call(value) === '[object ArrayBuffer]') {
      return { ok: true, kind: 'bytes', base64: await toBase64(value) };
    }
    if (typeof value === 'string') return { ok: true, kind: 'text', text: value };
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
      return { ok: true, kind: 'text', text: String(value) };
    }
    if (typeof value === 'object') {
      const json = JSON.stringify(value);
      if (typeof json !== 'string') throw new TypeError('The returned value has no JSON form.');
      return { ok: true, kind: 'json', json };
    }
    throw new TypeError(`A ${typeof value} cannot be returned.`);
  };

  const findPage = async (browser, targetId) => {
    for (const target of browser.targets()) {
      if (target.type() !== 'page') continue;
      const session = await target.createCDPSession();
      try {
        const { targetInfo } = await session.send('Target.getTargetInfo');
        if (targetInfo.targetId === targetId) return await target.page();
      } finally {
        await session.detach().catch(() => undefined);
      }
    }
    return null;
  };

  let browser;
  try {
    browser = await globalThis.Puppeteer.connect(input.connect);
  } catch (error) {
    return failure('connect', error);
  }

  try {
    let page;
    try {
      page = await findPage(browser, input.targetId);
    } catch (error) {
      return failure('connect', error);
    }
    if (!page) return failure('connect', new Error('The page for this request was not found.'));

    let entry;
    const moduleUrl = URL.createObjectURL(new Blob([input.code], { type: 'text/javascript' }));
    try {
      entry = (await import(moduleUrl)).default;
    } catch (error) {
      return failure('load', error);
    } finally {
      URL.revokeObjectURL(moduleUrl);
    }
    if (typeof entry !== 'function') {
      return failure('load', new TypeError('The module has no default export that is a function.'));
    }

    let value;
    try {
      value = await entry({ page, context: input.context });
    } catch (error) {
      return failure('run', error);
    }

    try {
      return await describe(value);
    } catch (error) {
      return failure('result', error);
    }
  } finally {
    try {
      await browser.disconnect();
    } catch {
      // The caller's code may already have closed the connection.
    }
  }
};
