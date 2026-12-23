import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { startFixtureSite, type FixtureSite } from '../helpers/fixture-site.ts';
import { startTestServer, type TestServer } from '../helpers/server.ts';
import { closeAll, expectStatus, expectTextError, post, restPaths } from './helpers.ts';

const CLICK_THE_LINK = `export default async ({ page, context }) => {
  await page.goto(context.url);
  await page.click('#dl');
}`;
// Navigating straight to a file ends the navigation, which the driver reports as a failed goto.
const OPEN_DIRECTLY = 'export default async ({ page, context }) => { await page.goto(context.url).catch(() => {}); }';

describe('POST /download', { timeout: 300_000 }, () => {
  let server: TestServer;
  let site: FixtureSite;

  const leftovers = async (): Promise<string[]> => {
    try {
      return await readdir(join(server.dataDir, 'downloads'));
    } catch {
      return [];
    }
  };

  before(async () => {
    site = await startFixtureSite();
    site.route('/archive.bin', async (_req, res) => {
      const pixel = Buffer.from(await (await fetch(site.url('/pixel.png'))).arrayBuffer());
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': 'attachment; filename="pic ture.png"',
      });
      res.end(pixel);
    });
    site.route('/stalled', (_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': 'attachment; filename="stalled.bin"',
        'Content-Length': '5000000',
      });
      res.write(Buffer.alloc(64 * 1024, 7));
      setTimeout(() => res.destroy(), 500);
    });
    // The longest case waits out the 30 seconds a download is given to begin.
    server = await startTestServer({ TIMEOUT: '120000' });
  });

  after(() => closeAll(server, site));

  test('returns the downloaded file at all four paths', async () => {
    for (const path of restPaths('download')) {
      const reply = await post(server, path, { code: CLICK_THE_LINK, context: { url: site.url('/download-page') } });
      expectStatus(reply, 200);
      assert.equal(reply.text, 'id,name\n1,alpha\n2,beta\n');
      assert.equal(reply.type, 'text/csv');
      assert.match(reply.headers.get('content-disposition') ?? '', /^attachment; filename="report\.csv"/);
    }
    assert.deepEqual(await leftovers(), []);
  });

  test('sniffs the content type from the bytes and keeps the suggested name', async () => {
    const reply = await post(server, '/download', { code: OPEN_DIRECTLY, context: { url: site.url('/archive.bin') } });
    expectStatus(reply, 200);
    assert.equal(reply.type, 'image/png');
    assert.deepEqual(reply.bytes.subarray(0, 4), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    assert.match(
      reply.headers.get('content-disposition') ?? '',
      /filename="pic ture\.png"; filename\*=UTF-8''pic%20ture\.png/,
    );
    assert.deepEqual(await leftovers(), []);
  });

  test('answers 404 when the code starts no download', async () => {
    const reply = await post(server, '/download', { code: 'export default async () => "nothing to fetch";' });
    expectTextError(reply, 404, /no download started/);
    assert.deepEqual(await leftovers(), []);
  });

  test('answers 502 when the download is cut short', async () => {
    const reply = await post(server, '/download', { code: OPEN_DIRECTLY, context: { url: site.url('/stalled') } });
    expectTextError(reply, 502, /cancelled or interrupted/);
    assert.deepEqual(await leftovers(), []);
  });

  test('reports failing code like /function does, and still cleans up', async () => {
    expectTextError(
      await post(server, '/download', { code: 'export default async () => { return 1 +; }' }),
      400,
      /SyntaxError/,
    );
    expectTextError(
      await post(server, '/download', { code: 'export default async () => { throw new Error("no file today"); }' }),
      500,
      /no file today/,
    );
    assert.deepEqual(await leftovers(), []);
  });
});
