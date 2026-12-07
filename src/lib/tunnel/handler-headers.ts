/**
 * Extra headers for requests to the developer's webhook handler (`listen`
 * forwards and `event replay`): Basic auth and `-H/--header` values.
 *
 * Chargebee sends `Authorization: Basic …` to an endpoint that has a username or
 * password, and no signature header, so a handler's auth check can only be
 * tested locally if the CLI sends the same header. The CLI never prints these
 * values: errors name the option or header, never what it holds.
 */

/** `User-Agent` Chargebee's webhook deliveries send. */
export const WEBHOOK_USER_AGENT = "ChargeBee";

/** `user:password` for the handler's Basic auth, when no option gives credentials. */
export const BASIC_AUTH_ENV = "CHARGEBEE_WEBHOOK_BASIC_AUTH";

export interface BasicCredentials {
  username: string;
  password: string;
}

/**
 * `Basic base64(username:password)`, encoded as Chargebee's webhook delivery
 * does it: either part may be empty.
 */
export function basicAuthValue({ username, password }: BasicCredentials): string {
  return `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`;
}

function decodeUserinfo(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

/**
 * Take `user:password@` out of an absolute URL. The credentials come back
 * decoded (`p%40ss` → `p@ss`) and the URL without them, so it can be printed.
 * A URL without credentials is returned exactly as given.
 */
export function splitUrlCredentials(url: string): { url: string; credentials?: BasicCredentials } {
  const parsed = new URL(url);
  if (!parsed.username && !parsed.password) return { url };
  const credentials = {
    username: decodeUserinfo(parsed.username),
    password: decodeUserinfo(parsed.password),
  };
  parsed.username = "";
  parsed.password = "";
  return { url: parsed.href, credentials };
}

/** Replace `user:pass@` in URL-like text with `***@`, for messages that echo what the user typed. */
export function redactUrlCredentials(text: string): string {
  return text.replace(/^(\s*[a-z][a-z0-9+.-]*:\/\/)[^/?#]*@/i, "$1***@");
}

/** RFC 9110 field-name: a token. */
const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** Headers the request sets itself, or that only mean something on one connection. */
const MANAGED_HEADERS = new Set([
  "host",
  "content-length",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "proxy-authorization",
]);

/** Parse one `-H/--header` value, `Name: value`. Errors never include the value. */
export function parseHeaderOption(raw: string): { name: string; value: string } {
  const colon = raw.indexOf(":");
  if (colon < 0) {
    throw new Error(`--header must be "Name: value", e.g. --header "X-Api-Token: abc".`);
  }
  const name = raw.slice(0, colon).trim();
  if (!HEADER_NAME_RE.test(name)) {
    throw new Error(`--header: ${JSON.stringify(name)} isn't a valid header name.`);
  }
  if (MANAGED_HEADERS.has(name.toLowerCase())) {
    throw new Error(`--header can't set ${name}: the CLI sets it for each request.`);
  }
  // Checked on the raw text: trim() would quietly drop a leading or trailing CR/LF.
  if (/[\r\n\0]/.test(raw)) {
    throw new Error(`--header ${name} can't contain line breaks.`);
  }
  const value = raw.slice(colon + 1).trim();
  try {
    new Headers([[name, value]]);
  } catch {
    throw new Error(`--header: the value of ${name} isn't a valid header value.`);
  }
  return { name, value };
}

export interface HandlerHeaderOptions {
  /** `-H/--header` values, in the order given. */
  headers?: readonly string[];
  /** `--basic-auth` value: `user:password`, or `user` to be asked for the password. */
  basicAuth?: string;
  /** Credentials taken out of `--forward-to`. */
  urlCredentials?: BasicCredentials;
  /** Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Ask for a password; undefined when there's no terminal. Defaults to a hidden prompt. */
  askPassword?: (username: string) => Promise<string | undefined>;
}

/** `--basic-auth` and `-H/--header`, worded the same on `listen` and `event replay`. */
export const BASIC_AUTH_OPTION = "--basic-auth <user[:password]>";
export const BASIC_AUTH_OPTION_HELP =
  `Send Basic auth to your handler, as Chargebee does for an endpoint with a username and password ` +
  `(asks for a missing password; or set ${BASIC_AUTH_ENV}=user:password)`;
export const HEADER_OPTION = "-H, --header <header>";
export const HEADER_OPTION_HELP = `Add a header to each request, as "Name: value" (repeatable)`;

/** Commander collector for a repeatable `-H/--header`. */
export function collectHeaderOption(value: string, previous: string[] | undefined): string[] {
  return [...(previous ?? []), value];
}

/** Thrown when the user cancels the password prompt. */
export class PromptCancelledError extends Error {
  constructor() {
    super("Cancelled.");
    this.name = "PromptCancelledError";
  }
}

async function promptPassword(username: string): Promise<string | undefined> {
  const { canPrompt, password, isCancel } = await import("../prompts.js");
  if (!canPrompt()) return undefined;
  const answer = await password({ message: `Basic auth password for ${username}` });
  if (isCancel(answer)) throw new PromptCancelledError();
  return (answer as string | undefined) ?? "";
}

function splitPair(value: string): BasicCredentials {
  const colon = value.indexOf(":");
  return { username: value.slice(0, colon), password: value.slice(colon + 1) };
}

async function basicAuthFromOption(value: string, ask: HandlerHeaderOptions["askPassword"]): Promise<BasicCredentials> {
  if (!value) throw new Error(`--basic-auth needs a username, e.g. --basic-auth dev.`);
  if (value.includes(":")) return splitPair(value);
  const password = await (ask ?? promptPassword)(value);
  if (password === undefined) {
    throw new Error(
      `--basic-auth ${value} has no password, and there's no terminal to ask for it.\n\n` +
        `  Set ${BASIC_AUTH_ENV}=${value}:<password>, or pass --basic-auth ${value}:<password>.`,
    );
  }
  return { username: value, password };
}

/**
 * Build the extra headers for every request to the handler. `Authorization`
 * comes from the first of: `--basic-auth` or `-H "Authorization: …"` (never
 * both), credentials in `--forward-to`, `CHARGEBEE_WEBHOOK_BASIC_AUTH`.
 * Credentials in the URL are supported but not advertised, so no message
 * mentions them. `-H` values are applied after Basic auth; a repeated name
 * keeps the last value. Throws with a printable message.
 */
export async function resolveHandlerHeaders(opts: HandlerHeaderOptions): Promise<Headers> {
  const parsed = (opts.headers ?? []).map(parseHeaderOption);
  const headerSetsAuth = parsed.some((h) => h.name.toLowerCase() === "authorization");

  if (headerSetsAuth && opts.basicAuth !== undefined) {
    throw new Error(`--header "Authorization: …" can't be combined with --basic-auth. Use one.`);
  }

  let credentials: BasicCredentials | undefined;
  if (opts.basicAuth !== undefined) {
    credentials = await basicAuthFromOption(opts.basicAuth, opts.askPassword);
  } else if (!headerSetsAuth) {
    credentials = opts.urlCredentials;
    const fromEnv = (opts.env ?? process.env)[BASIC_AUTH_ENV];
    if (!credentials && fromEnv) {
      if (!fromEnv.includes(":")) throw new Error(`${BASIC_AUTH_ENV} must be username:password.`);
      credentials = splitPair(fromEnv);
    }
  }

  const headers = new Headers();
  if (credentials) headers.set("Authorization", basicAuthValue(credentials));
  for (const { name, value } of parsed) headers.set(name, value);
  return headers;
}

/**
 * Add the CLI's default `User-Agent` (unless the request already has one), then
 * the extra headers, which replace any header of the same name.
 */
export function applyHandlerHeaders(target: Headers, extra?: Headers): void {
  if (!target.has("user-agent")) target.set("User-Agent", WEBHOOK_USER_AGENT);
  extra?.forEach((value, name) => target.set(name, value));
}
