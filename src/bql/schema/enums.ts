const COUNTRY_CODES =
  'AD AE AF AG AL AM AO AR AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BM BN BO BQ BR BS BT BW BY BZ CA CD CG CH CI CL ' +
  'CM CN CO CR CU CV CW CY CZ DE DJ DK DM DO DZ EC EE EG ES ET FI FJ FO FR GA GB GD GE GF GG GH GI GM GN GP GR GT GU ' +
  'GY HK HN HR HT HU ID IE IL IM IN IQ IR IS IT JE JM JO JP KE KG KH KN KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY ' +
  'MA MC MD ME MG MK ML MM MN MO MQ MR MS MT MU MV MW MX MY MZ NA NC NG NI NL NO NP NZ OM PA PE PF PG PH PK PL PR PS ' +
  'PT PY QA RE RO RS RU RW SC SE SG SI SK SL SM SN SO SR SS ST SV SX SY SZ TC TG TH TJ TN TR TT TW TZ UA UG US UY UZ ' +
  'VC VE VG VI VN WS YT ZA ZM ZW';

export const ENUMS_SDL = /* GraphQL */ `
"How the attribute list of a clean-up is read."
enum AttributeMode {
  "Keep only the listed attributes."
  ALLOW
  "Remove only the listed attributes."
  DENY
}

"Challenge kinds named by the solving steps. This server solves none of them."
enum CaptchaTypes {
  cloudflare
  recaptcha
  recaptchaV3
  geetest
  normal
  numberCaptcha
  friendlyCaptcha
  capy
  textCaptcha
  amazonWaf
  datadome
  akamai
  lemin
  mtcaptcha
  slider
  audio
  funcaptcha
  click
  yandex
  math
  perimeterx
}

enum ConsoleMessageType {
  log
  debug
  info
  error
  warning
  dir
  dirxml
  table
  trace
  clear
  startGroup
  startGroupCollapsed
  endGroup
  assert
  profile
  profileEnd
  count
  timeEnd
  verbose
}

enum CookiePriority {
  Low
  Medium
  High
}

enum CookieSameSite {
  Strict
  Lax
  None
}

enum CookieSourceScheme {
  Unset
  NonSecure
  Secure
}

"Two-letter country codes accepted by the proxy step. This server has no proxy network."
enum CountryType {
  ${COUNTRY_CODES.split(' ').join('\n  ')}
}

enum InstructionsFormat {
  text
  markdown
}

enum InstructionsLayout {
  modal
  panel
}

enum LiveURLCompleteReason {
  timeout
  closed
  userDone
  userFailed
  userClosedBrowser
  viewerDisconnected
}

enum LiveURLFeedbackCategory {
  verification
  missingInfo
  pageBroken
  unexpected
  other
}

enum LiveURLMode {
  follow
  tab
}

enum LiveURLStreamType {
  jpeg
  png
}

enum MediaType {
  screen
  print
}

enum Method {
  CONNECT
  DELETE
  GET
  HEAD
  OPTIONS
  PATCH
  POST
  PUT
  TRACE
}

"How several filters on one step combine."
enum OperatorTypes {
  "Every given filter has to match."
  and
  "One matching filter is enough."
  or
}

enum PDFPageFormat {
  a0
  a1
  a2
  a3
  a4
  a5
  a6
  legal
  letter
  ledger
  tabloid
}

enum ProxyNetwork {
  residential
  datacenter
}

enum ResourceType {
  cspviolationreport
  document
  eventsource
  fetch
  font
  image
  manifest
  media
  other
  ping
  prefetch
  preflight
  script
  signedexchange
  stylesheet
  texttrack
  websocket
  xhr
}

enum ScreenshotType {
  jpeg
  png
  webp
}

enum VerifyTypes {
  cloudflare
}

enum WaitForFunctionPolling {
  "Check on every animation frame."
  raf
  "Check whenever the document changes."
  mutation
}

"Points in a page load that a navigating step can wait for."
enum WaitUntilGoto {
  "The new document has started to arrive."
  commit
  load
  domContentLoaded
  "Falls back to a quiet network when the page never reports this paint."
  firstMeaningfulPaint
  "Falls back to a quiet network when the page never reports this paint."
  firstContentfulPaint
  "Falls back to a quiet network when the page never reports it."
  interactiveTime
  "No request for half a second."
  networkIdle
  "At most two requests for half a second."
  networkAlmostIdle
}

enum WaitUntilHistory {
  commit
  domContentLoaded
  load
  networkIdle
  networkAlmostIdle
}
`;
