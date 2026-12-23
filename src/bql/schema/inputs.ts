export const INPUTS_SDL = /* GraphQL */ `
  "Trims markup or text before it is returned. The work happens on a copy inside the page."
  input CleanInput {
    "Drop elements that carry no readable text, such as scripts, styles, media and comments."
    removeNonTextNodes: Boolean
    "Strip attributes. Alone it strips all of them; with \`attributes\` it follows \`mode\`."
    removeAttributes: Boolean
    "Set to false to skip \`regexes\`."
    removeRegex: Boolean
    "Drop every element these CSS selectors match."
    selectors: [String!]
    "Attribute names for \`mode\`."
    attributes: [String]
    "Defaults to ALLOW when \`attributes\` is given."
    mode: AttributeMode
    "Patterns whose matches are cut from the result. They are evaluated inside the page."
    regexes: [String!]
  }

  input CookieInput {
    domain: String
    "Seconds since the Unix epoch. Leave out for a session cookie."
    expires: Float
    httpOnly: Boolean
    name: String!
    path: String
    priority: CookiePriority
    sourceScheme: CookieSourceScheme
    partitionKey: CookiePartitionKeyInput
    sameSite: CookieSameSite
    secure: Boolean
    "Used to work out the domain, path and scheme when \`domain\` is not given."
    url: String
    value: String!
  }

  input CookiePartitionKeyInput {
    sourceOrigin: String!
    hasCrossSiteAncestor: Boolean
  }

  input HeaderInput {
    name: String!
    value: String!
  }

  input HTMLResourcePathInput {
    "Absolute URL of a resource the markup refers to."
    url: String!
    "What to write in its place."
    path: String!
  }

  "Rewrites the links in returned markup, for example to point at saved copies."
  input HTMLRewriteInput {
    "Relative references are resolved against this URL before they are compared."
    baseURL: String!
    resources: [HTMLResourcePathInput!]!
  }

  input RequestInput {
    method: Method
    "Pattern for the request URL; \`*\` stands for any run of characters."
    url: String
  }

  input ResponseInput {
    statuses: [Int]
    codes: [Int] @deprecated(reason: "Use statuses.")
    "Pattern for the response URL; \`*\` stands for any run of characters."
    url: String
  }

  input ScreenshotClip {
    height: Float
    scale: Float
    width: Float
    x: Float
    y: Float
  }
`;
