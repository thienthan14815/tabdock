/* eslint-disable no-console */
import puppeteer from 'puppeteer-core';
import { endpoint, token } from './shared.mjs';

const seconds = Number(process.argv[2] ?? 60);
const browser = await puppeteer.connect({ browserWSEndpoint: `${endpoint}/chromium?token=${token}` });
try {
  const page = await browser.newPage();
  await page.goto('https://example.com/');
  const session = await page.createCDPSession();
  const { liveURL } = await session.send('Tabdock.liveURL', { timeout: seconds * 1000 });
  console.log('Open this link in your own browser:');
  console.log(liveURL);
  console.log(`The page stays open for ${seconds} seconds...`);
  await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
  console.log('Time is up, closing the browser.');
} finally {
  await browser.close();
}
