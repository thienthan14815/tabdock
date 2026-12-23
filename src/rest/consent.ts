/**
 * Containers that widely used consent tools and common hand-rolled banners put on a page. The list
 * is short on purpose: it hides well-known banners with a style rule and does nothing else. It does
 * not answer the consent question and it does not recognise banners outside this list.
 */
const CONSENT_SELECTORS = [
  '#onetrust-consent-sdk',
  '#onetrust-banner-sdk',
  '#CybotCookiebotDialog',
  '#CybotCookiebotDialogBodyUnderlay',
  '#usercentrics-root',
  '#didomi-host',
  '#qc-cmp2-container',
  '#truste-consent-track',
  '.truste_overlay',
  '.truste_box_overlay',
  '[id^="sp_message_container_"]',
  '.fc-consent-root',
  '#cookiescript_injected',
  '.osano-cm-window',
  '#iubenda-cs-banner',
  '#cmpbox',
  '#cmpbox2',
  '.cky-consent-container',
  '.cky-overlay',
  '#cookie-law-info-bar',
  '.cc-window',
  '.cc-banner',
  '#cookie-banner',
  '.cookie-banner',
  '#cookie-consent',
  '.cookie-consent',
  '#cookie-notice',
  '.cookie-notice',
  '#cookieConsent',
  '#gdpr-banner',
  '.gdpr-banner',
  '[aria-label="cookieconsent"]',
];

export const CONSENT_BANNER_CSS = `${CONSENT_SELECTORS.join(',\n')} {
  display: none !important;
  visibility: hidden !important;
}`;

export const CONSENT_NOTE =
  'blockConsentModals is partial: it hides a fixed list of well-known consent banners with a style rule; ' +
  'it does not answer the consent prompt and misses banners outside that list.';
