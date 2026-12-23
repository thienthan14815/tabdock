/* eslint-disable no-console */
import puppeteer from 'puppeteer-core';
import { endpoint, token } from './shared.mjs';

const browser = await puppeteer.connect({ browserWSEndpoint: `${endpoint}/chromium?token=${token}` });
try {
  const page = await browser.newPage();
  await page.goto('https://example.com/');
  console.log('Page title:', await page.title());
  console.log('Paragraphs:', await page.$$eval('p', (list) => list.length));
  console.log('Browser:', await browser.version());
} finally {
  await browser.close();
}
