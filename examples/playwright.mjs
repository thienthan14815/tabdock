/* eslint-disable no-console */
import { chromium } from 'playwright-core';
import { endpoint, token } from './shared.mjs';

const browser = await chromium.connect(`${endpoint}/chromium/playwright?token=${token}`);
try {
  const page = await browser.newPage();
  await page.goto('https://example.com/');
  console.log('Page title:', await page.title());
  console.log('First link:', await page.locator('a').first().getAttribute('href'));
  console.log('Browser:', browser.version());
} finally {
  await browser.close();
}
