export const OBJECTS_SDL = /* GraphQL */ `
  type AddScriptTagResponse {
    time: Float
  }

  type AddStyleTagResponse {
    time: Float
  }

  type Attribute {
    name: String
    value: String
  }

  type CaptchaResponse {
    found: Boolean
    solved: Boolean
    time: Float
    token: String
    error: String
  }

  type ClickResponse {
    selector: String
    time: Float
    x: Float
    y: Float
    "Present when the step was asked to wait for the navigation the click starts."
    navigation: HTTPResponse
  }

  type CloseLiveURLResponse {
    liveURLId: String!
  }

  type ConsoleMessageLocation {
    url: String
    lineNumber: Int
    columnNumber: Int
  }

  type ConsoleMessage {
    type: ConsoleMessageType
    text: String
    args: [String]
    location: ConsoleMessageLocation
    timestamp: Float
  }

  type CookieResponse {
    cookies: [StandardCookie]
    time: Float
  }

  type DefaultResponse {
    timeout: Float
  }

  type EmulateMediaTypeResponse {
    type: String
    time: Float
  }

  type EvaluateResponse {
    time: Float
    "Strings come back as they are; other values are written as JSON."
    value: String
  }

  type FindSecretsResponse {
    ok: Boolean!
    items: [SecretMatch!]
    truncated: Boolean
    error: String
    message: String
    vaults: [String!]
    time: Float
  }

  type FulfillResponse {
    time: Float
  }

  type Headers {
    name: String
    value: String
  }

  type HoverResponse {
    selector: String
    time: Float
    x: Float
    y: Float
  }

  type HTMLResponse {
    html: String
    time: Float
  }

  type HTTPHeadersResponse {
    headers: [HTTPHeaders]
    time: Float
  }

  type HTTPHeaders {
    name: String
    value: String
  }

  "What the page's main document answered. Fields are null when no response was involved."
  type HTTPResponse {
    ip: String
    port: Int
    status: Int
    time: Float
    "The status text, for example OK."
    text: String
    url: String
  }

  type JavaScriptResponse {
    enabled: Boolean
    time: Float
  }

  type LiveURLCompleteEvent {
    liveURLId: String!
    reason: LiveURLCompleteReason!
    targetId: String!
    feedback: LiveURLFeedback
  }

  type LiveURLFeedback {
    category: LiveURLFeedbackCategory
    message: String
  }

  type LiveURLResponse {
    browserId: String!
    "When the browser stops waiting for someone to come back, as milliseconds since the Unix epoch."
    browserExpiresAt: Float
    targetId: String
    liveURLId: String
    liveURL: String
    timeout: Float
  }

  type LoadSecretResponse {
    ok: Boolean!
    error: String
    message: String
    time: Float
  }

  type MapSelectorResponse {
    innerHTML: String
    innerText: String
    id: String
    class: [String]
    attribute(name: String): Attribute
    "Looks inside this element. The lookup is immediate; \`timeout\` and \`wait\` have no effect here."
    mapSelector(selector: String!, timeout: Float, wait: Boolean = true): [MapSelectorResponse]
  }

  type MarkdownResponse {
    markdown: String
    time: Float
  }

  type PDFResponse {
    base64: String
    "Size of the document in bytes."
    size: Float
    time: Float
  }

  type ProxyResponse {
    time: Float
  }

  type QuerySelectorResponse {
    childElementCount: Float
    className: String
    id: String
    innerHTML: String
    innerText: String
    localName: String
    outerHTML: String
  }

  type ReconnectionResponse {
    "POST further documents here to keep driving the same browser. Add your token."
    browserQLEndpoint: String
    "Connect a DevTools-protocol client here. Add your token."
    browserWSEndpoint: String
    devtoolsFrontendUrl: String
    webSocketDebuggerUrl: String
  }

  type RejectResponse {
    time: Float
    enabled: Boolean
  }

  type RequestResponse {
    url: String
    method: Method
    type: ResourceType
    headers: [Headers]
  }

  type ResponseResponse {
    status: Int
    url: String
    method: Method
    type: ResourceType
    headers: [Headers]
    "Null when the browser no longer holds the body."
    body: String
    base64Encoded: Boolean!
  }

  type SaveSecretResponse {
    existingRef: String
    ok: Boolean!
    ref: String
    error: String
    message: String
    vaults: [String!]
    time: Float
  }

  type ScreenshotResponse {
    base64: String
    format: String
    time: Float
  }

  type ScrollResponse {
    selector: String
    time: Float
    "Horizontal scroll position of the page afterwards."
    x: Float
    "Vertical scroll position of the page afterwards."
    y: Float
  }

  type SecretMatch {
    vault: String!
    vaultId: String!
    itemId: String!
    title: String!
    username: String
    websites: [String!]!
    ref: String
    updatedAt: String!
  }

  type SelectResponse {
    selector: String
    time: Float
    value: StringOrArray
  }

  type SignInStatusResponse {
    outcome: String!
    verification: String
    challenge: String
    time: Float
  }

  type StandardCookie {
    domain: String
    expires: Float
    httpOnly: Boolean
    name: String!
    path: String
    sameSite: CookieSameSite
    secure: Boolean
    value: String!
    "Put together from the cookie's scheme, domain and path."
    url: String
  }

  type StopSessionRecordingResponse {
    success: Boolean
    error: String
  }

  type SwitchWindowResponse {
    success: Boolean!
    error: String
    title: String
    url: String
    navigation: HTTPResponse
  }

  type TextResponse {
    text: String
    time: Float
  }

  type TitleResponse {
    title: String
  }

  type TypeResponse {
    selector: String
    text: String
    time: Float
    x: Float
    y: Float
  }

  type UpdateSecretResponse {
    ok: Boolean!
    ref: String
    error: String
    message: String
    time: Float
  }

  type URLResponse {
    url: String
  }

  type UserAgentResponse {
    userAgent: String
    time: Float
  }

  type VerifyResponse {
    found: Boolean
    solved: Boolean
    time: Float
  }

  type ViewportResponse {
    width: Float
    height: Float
    deviceScaleFactor: Float
    mobile: Boolean
    hasTouch: Boolean
    landscape: Boolean
    time: Float
  }

  type WaitForEvent {
    time: Float
  }

  type WaitForFunction {
    time: Float
  }

  type WaitForRequest {
    time: Float
    url: String
  }

  type WaitForResponse {
    time: Float
    status: Int
    url: String
  }

  type WaitForSelector {
    height: Float
    selector: String
    time: Float
    y: Float
    x: Float
    width: Float
  }

  type WaitForTimeout {
    time: Float
  }

  type WindowInfo {
    targetId: String!
    url: String
    title: String
    "True for the window later steps act on."
    active: Boolean!
    browserContextId: String
  }
`;
