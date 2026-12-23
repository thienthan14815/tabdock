export const OPERATIONS_SDL = /* GraphQL */ `
  """
  Remembers the value of a field so later steps can use it: write \${name} inside any string
  argument that follows. Only strings, numbers and booleans can be remembered.
  """
  directive @export(as: String!) on FIELD

  "A number, or a string with a CSS unit such as \\"10cm\\"."
  scalar FloatOrString

  "One string or a list of strings."
  scalar StringOrArray

  "Instruction text, or an object the live view understands."
  scalar StringOrInstructions

  type Query {
    "Product and version of the browser that serves this request."
    browser: String
    "Names of the mutation steps this server carries out itself."
    capabilities: [String!]!
    "Version of this server."
    version: String
  }

  """
  Steps run one after another in the order they are written. A step that fails comes back as null
  with an entry in \`errors\`; the steps after it still run.

  Selectors come in three forms. A CSS selector matches inside the page's main document. A string
  that is not valid CSS is evaluated in the page as a JavaScript expression that returns an element
  or a list of elements; an expression that also reads as CSS, such as \`document.body\`, has to be
  wrapped in parentheses. A string starting with \`<\` searches every frame and every open shadow
  root; if the first word after \`<\` is not CSS and more text follows, it is a pattern (\`*\` matches
  anything) that the frame's URL has to match.
  """
  type Mutation {
    "Adds a script element to the page, from a URL or from inline source."
    addScriptTag(url: String, content: String, id: String, type: String): AddScriptTagResponse

    "Adds a stylesheet to the page, from a URL or from inline source."
    addStyleTag(url: String, content: String): AddStyleTagResponse

    "Sets the credentials used when a site asks for HTTP authentication. Scoping them to an origin is not supported."
    authenticate(username: String!, password: String!, origin: String): HTTPResponse

    "Goes one entry back in the tab's history."
    back(timeout: Float, waitUntil: WaitUntilHistory = load): HTTPResponse

    "Ticks or clears a checkbox or radio button by clicking it when its state differs."
    checkbox(
      checked: Boolean!
      selector: String!
      scroll: Boolean = true
      timeout: Float
      visible: Boolean = false
      wait: Boolean = true
    ): ClickResponse

    "Clicks an element, or a point of the viewport when only \`x\` and \`y\` are given."
    click(
      selector: String
      x: Float
      y: Float
      scroll: Boolean = true
      timeout: Float
      visible: Boolean = false
      wait: Boolean = true
      "Also wait for the navigation the click starts."
      waitUntil: WaitUntilGoto
    ): ClickResponse

    "Ends a live view. The browser keeps running."
    closeLiveURL(liveURLId: String!): CloseLiveURLResponse!

    "Replaces the page with the given markup."
    content(html: String!, timeout: Float, waitUntil: WaitUntilHistory, waitUntilAll: [WaitUntilHistory!]): HTTPResponse

    "Stores the given cookies, then returns every cookie the browser holds."
    cookies(cookies: [CookieInput]): CookieResponse

    emulateMediaType(type: MediaType!): EmulateMediaTypeResponse

    """
    Runs JavaScript in the page and returns its result. \`content\` is either one expression or a
    function body that uses \`return\`. \`url\` names a script to fetch and run the same way.
    """
    evaluate(content: String, timeout: Float, url: String): EvaluateResponse

    "Not available: this server has no secret store."
    findSecrets(query: String!, vault: String, limit: Int = 20): FindSecretsResponse

    "Goes one entry forward in the tab's history."
    forward(timeout: Float, waitUntil: WaitUntilHistory = load): HTTPResponse

    "Answers matching requests with a prepared response instead of sending them. \`regex\` is not supported."
    fulfill(
      url: [String]
      regex: [String]
      method: [Method]
      type: [ResourceType]
      operator: OperatorTypes = or
      status: Int = 200
      contentType: String
      body: String
      base64Body: String
      headers: [HeaderInput]
    ): FulfillResponse

    "Opens an http or https URL in the tab. The server's destination rules apply; other schemes are refused."
    goto(
      url: String!
      timeout: Float
      waitUntil: WaitUntilGoto = load
      "Wait for all of these instead of \`waitUntil\`."
      waitUntilAll: [WaitUntilGoto!]
      referer: String
      referrerPolicy: String
    ): HTTPResponse

    "Moves the pointer over an element or a point of the viewport."
    hover(
      scroll: Boolean = true
      selector: String
      timeout: Float
      visible: Boolean = false
      wait: Boolean = true
      x: Float
      y: Float
    ): HoverResponse

    "Returns the markup of the page, or of the first element a selector matches."
    html(
      selector: String
      timeout: Float
      visible: Boolean = false
      clean: CleanInput
      rewrite: HTMLRewriteInput
    ): HTMLResponse

    """
    Runs the nested steps when the condition holds right now; nothing is waited for. Without a
    match the field is null and that is not an error.
    """
    if(
      operator: OperatorTypes = or
      "Holds when the page has sent a matching request."
      request: RequestInput
      "Holds when the page has received a matching response."
      response: ResponseInput
      "Holds when an element matches."
      selector: String
      "The element also has to be visible inside the viewport."
      visible: Boolean = false
    ): Mutation

    "The opposite of \`if\`: runs the nested steps when the condition does not hold."
    ifnot(operator: OperatorTypes = or, request: RequestInput, response: ResponseInput, selector: String): Mutation

    "Turns JavaScript on or off for later navigations. Without an argument it reports the current setting."
    javaScriptEnabled(enabled: Boolean): JavaScriptResponse

    "Creates a link a person can open to watch and use the page. Needs the live-view module."
    liveURL(
      "Keep the browser running for \`timeout\` after this request ends."
      detached: Boolean = false
      targetId: String
      mode: LiveURLMode
      captureScale: Int = 1
      timeout: Float
      interactable: Boolean = true
      fileUpload: Boolean = true
      type: LiveURLStreamType = jpeg
      quality: Int = 70
      resizable: Boolean = true
      showBrowserInterface: Boolean = false
      allowUserNavigation: Boolean = false
      allowCloseBrowser: Boolean = false
      showTimer: Boolean = false
      instructionsLayout: InstructionsLayout = modal
      compressed: Boolean = true
      emulateComponents: Boolean = true
      instructions: StringOrInstructions
      instructionsFormat: InstructionsFormat = text
      instructionsTitle: String
      steps: [String!]
      currentStep: Int
      doneLabel: String
      failLabel: String
      requesterName: String
    ): LiveURLResponse

    "Not available: this server has no secret store."
    loadSecret(ref: String!, selector: String): LoadSecretResponse

    "Returns every element a selector matches, or null when there is none."
    mapSelector(selector: String!, timeout: Float, wait: Boolean = true): [MapSelectorResponse]

    "Returns the page, or one element, converted to Markdown."
    markdown(selector: String, timeout: Float, visible: Boolean = false): MarkdownResponse

    "Prints the page to PDF."
    pdf(
      displayHeaderFooter: Boolean
      format: PDFPageFormat
      footerTemplate: String
      generateDocumentOutline: Boolean
      generateTaggedPDF: Boolean
      landscape: Boolean
      printBackground: Boolean
      omitBackground: Boolean
      scale: Float
      timeout: Float
      waitForImages: Boolean
      waitForFonts: Boolean
      "Print the whole page on a single sheet sized to its content."
      fullPage: Boolean
      width: FloatOrString
      headerTemplate: String
      height: FloatOrString
      marginBottom: FloatOrString
      marginLeft: FloatOrString
      marginRight: FloatOrString
      marginTop: FloatOrString
      pageRanges: String
      preferCSSPageSize: Boolean
      "ReturnAsBase64 or ReturnAsStream. The result is base64 either way."
      transferMode: String
    ): PDFResponse

    "Sets the time limit later steps use when they are not given one."
    preferences(timeout: Float = 30000): DefaultResponse

    "Not available: there is no proxy network, and requests cannot be routed one by one. Use the externalProxyServer query parameter."
    proxy(
      network: ProxyNetwork
      country: CountryType
      city: String
      state: String
      sticky: Boolean
      preset: String
      server: String
      verifyUpstreamCertificate: Boolean
      method: [Method]
      operator: OperatorTypes = or
      type: [ResourceType]
      url: [String]
    ): ProxyResponse

    "Describes every element a selector matches."
    querySelectorAll(selector: String!, timeout: Float, visible: Boolean = false): [QuerySelectorResponse]

    "Describes the first element a selector matches, or null when there is none."
    querySelector(selector: String!, timeout: Float, visible: Boolean = false): QuerySelectorResponse

    "Keeps the browser running after this request so it can be picked up again within \`timeout\`."
    reconnect(timeout: Float = 30000): ReconnectionResponse

    "Blocks matching requests. \`enabled: false\` removes every block set earlier. \`regex\` is not supported."
    reject(
      enabled: Boolean = true
      method: [Method]
      operator: OperatorTypes = or
      type: [ResourceType]
      url: [String]
      regex: [String]
    ): RejectResponse

    reload(timeout: Float, waitUntil: WaitUntilHistory = load): HTTPResponse

    "Lists the requests the page has made that match the filters, waiting for the first one if needed."
    request(
      type: [ResourceType]
      method: [Method]
      timeout: Float
      url: [String]
      wait: Boolean = true
      operator: OperatorTypes = or
    ): [RequestResponse]

    "Lists the responses the page has received that match the filters, waiting for the first one if needed."
    response(
      status: [Int]
      method: [Method]
      operator: OperatorTypes = or
      timeout: Float
      type: [ResourceType]
      url: [String]
      wait: Boolean = true
    ): [ResponseResponse]

    "Not available: this server has no secret store."
    saveSecret(
      vault: String
      title: String!
      username: String!
      password: String!
      website: String
      rejectDuplicate: Boolean = false
    ): SaveSecretResponse

    "Captures the viewport, the whole page, a region or one element."
    screenshot(
      captureBeyondViewport: Boolean
      clip: ScreenshotClip
      fromSurface: Boolean
      fullPage: Boolean
      omitBackground: Boolean
      optimizeForSpeed: Boolean
      quality: Float
      selector: String
      type: ScreenshotType
      timeout: Float
      waitForImages: Boolean
    ): ScreenshotResponse

    "Scrolls an element into view, scrolls to a position, or walks down the whole page."
    scroll(
      selector: String
      throughPage: Boolean = false
      timeout: Float
      visible: Boolean = false
      wait: Boolean = true
      x: Float
      y: Float
    ): ScrollResponse

    "Chooses one or more options of a select element by value."
    select(
      timeout: Float
      scroll: Boolean = true
      selector: String!
      value: StringOrArray!
      visible: Boolean = false
      wait: Boolean = true
    ): SelectResponse

    "Sends these headers with every later request of the page."
    setExtraHTTPHeaders(headers: [HeaderInput]): HTTPHeadersResponse

    "Not available: sign-in assistance is not part of this server."
    signInStatus(timeout: Float): SignInStatusResponse

    "Not available: this server does not solve CAPTCHAs."
    solve(type: CaptchaTypes, timeout: Float, wait: Boolean = true): CaptchaResponse

    "Not available: this server does not solve CAPTCHAs."
    solveImageCaptcha(captchaSelector: String!, inputSelector: String!, timeout: Float): CaptchaResponse

    "Not available: session replay is not part of this server."
    stopSessionRecording: StopSessionRecordingResponse

    "Makes another open window the one later steps act on. Give its id, a URL or title pattern, or \`newest\`."
    switchToWindow(
      targetId: String
      url: String
      title: String
      newest: Boolean = false
      timeout: Float = 5000
      waitUntil: WaitUntilGoto
    ): SwitchWindowResponse

    "Returns the visible text of an element."
    text(timeout: Float, selector: String = "html", visible: Boolean = false, clean: CleanInput): TextResponse

    title: TitleResponse

    "Clicks an element and types into it key by key, pausing a random time from \`delay\` between keys."
    type(
      text: String!
      selector: String!
      "Shortest and longest pause between keys, in milliseconds."
      delay: [Int] = [50, 200]
      "Wait until the element is not disabled."
      interactable: Boolean = true
      scroll: Boolean = true
      timeout: Float
      visible: Boolean = false
      wait: Boolean = true
    ): TypeResponse

    "Not available: this server has no secret store."
    updateSecret(
      vaultId: String!
      itemId: String!
      title: String
      username: String
      password: String
      website: String
    ): UpdateSecretResponse

    url: URLResponse

    userAgent(userAgent: String!): UserAgentResponse

    "Not available: this server does not take part in challenge verification."
    verify(type: VerifyTypes!, timeout: Float, wait: Boolean = true): CaptchaResponse
      @deprecated(reason: "Challenge handling is not part of this server.")

    viewport(
      width: Float!
      height: Float!
      deviceScaleFactor: Float = 1
      mobile: Boolean = false
      hasTouch: Boolean = false
      landscape: Boolean = false
    ): ViewportResponse

    "Waits until the named DOM event reaches the window or the document."
    waitForEvent(event: String!, timeout: Float): WaitForEvent

    "Waits until a JavaScript expression, or the function it evaluates to, returns a truthy value in the page."
    waitForFunction(fn: String!, polling: Float, pollingType: WaitForFunctionPolling, timeout: Float): WaitForFunction

    "Waits for the tab to load a new document. Only navigations that start after this step count."
    waitForNavigation(timeout: Float, waitUntil: WaitUntilGoto = load): HTTPResponse

    waitForNetworkIdle(idleTime: Float = 500, concurrency: Int = 0, timeout: Float): WaitForTimeout

    "Waits for a matching request. One the page sent since the previous step began also counts."
    waitForRequest(method: Method, operator: OperatorTypes = or, timeout: Float, url: String): WaitForRequest

    "Waits for a matching response, for as long as the time limit set with \`preferences\`. One the page received since the previous step began also counts."
    waitForResponse(codes: [Int], operator: OperatorTypes = or, statuses: [Int], url: String): WaitForResponse

    "Waits until an element matches, or with \`hidden\` until none is shown any more."
    waitForSelector(
      selector: String!
      timeout: Float
      visible: Boolean = false
      hidden: Boolean = false
    ): WaitForSelector

    "Pauses for the given number of milliseconds."
    waitForTimeout(time: Float!): WaitForTimeout

    "Starts listening for a DOM event without waiting, so a later \`waitForEvent\` cannot miss it."
    watchEvent(event: String!): WaitForEvent

    "Lists the open windows and tabs of the browser."
    windows: [WindowInfo]
  }

  "Declared so documents that mention them can be read; running one needs a streaming transport this server does not have."
  type Subscription {
    console: ConsoleMessage
    liveComplete: LiveURLCompleteEvent!
    request(url: [String], method: [Method], type: [ResourceType], operator: OperatorTypes = or): RequestResponse
    response(
      url: [String]
      status: [Int]
      method: [Method]
      type: [ResourceType]
      operator: OperatorTypes = or
    ): ResponseResponse
  }
`;
