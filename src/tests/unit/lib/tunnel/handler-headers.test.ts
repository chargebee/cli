import { afterEach, describe, expect, test } from "bun:test";

import { __resetPromptsForTest, __setPromptsForTest } from "../../../../lib/prompts.js";
import {
  applyHandlerHeaders,
  BASIC_AUTH_ENV,
  basicAuthValue,
  collectHeaderOption,
  parseHeaderOption,
  PromptCancelledError,
  redactUrlCredentials,
  resolveHandlerHeaders,
  splitUrlCredentials,
  WEBHOOK_USER_AGENT,
} from "../../../../lib/tunnel/handler-headers.js";

function entries(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((v, k) => {
    out[k] = v;
  });
  return out;
}

const basic = (pair: string) => `Basic ${Buffer.from(pair, "utf8").toString("base64")}`;

describe("basicAuthValue", () => {
  test.each([
    [{ username: "dev", password: "s3cret" }, "dev:s3cret"],
    [{ username: "dev", password: "" }, "dev:"],
    [{ username: "", password: "s3cret" }, ":s3cret"],
    [{ username: "dév", password: "p@ss:wörd" }, "dév:p@ss:wörd"],
  ])("encodes %o as UTF-8 user:password", (credentials, pair) => {
    expect(basicAuthValue(credentials)).toBe(basic(pair));
  });
});

describe("splitUrlCredentials", () => {
  test("returns a URL without credentials exactly as given", () => {
    expect(splitUrlCredentials("http://localhost:3000")).toEqual({ url: "http://localhost:3000" });
  });

  test("takes credentials out of the URL, decoded", () => {
    expect(splitUrlCredentials("https://dev:p%40ss%3Aword@app.localhost:8443/webhooks?x=1")).toEqual({
      url: "https://app.localhost:8443/webhooks?x=1",
      credentials: { username: "dev", password: "p@ss:word" },
    });
  });

  test("handles a username or a password alone", () => {
    expect(splitUrlCredentials("http://dev@localhost:3000/x").credentials).toEqual({ username: "dev", password: "" });
    expect(splitUrlCredentials("http://:pw@localhost:3000/x").credentials).toEqual({ username: "", password: "pw" });
  });

  test("keeps a part that isn't valid percent-encoding as typed", () => {
    expect(splitUrlCredentials("http://dev:100%25@localhost/x").credentials?.password).toBe("100%");
    expect(splitUrlCredentials("http://dev:%E0%A4%A@localhost/x").credentials?.password).toBe("%E0%A4%A");
  });
});

describe("redactUrlCredentials", () => {
  test.each([
    ["https://dev:s3cret@localhost/x", "https://***@localhost/x"],
    ["ftp://dev:p@ss@host/x", "ftp://***@host/x"],
    ["http://localhost:3000/a@b", "http://localhost:3000/a@b"],
    ["localhost:3000", "localhost:3000"],
  ])("%s -> %s", (input, expected) => {
    expect(redactUrlCredentials(input)).toBe(expected);
  });
});

describe("parseHeaderOption", () => {
  test("splits on the first colon and trims both sides", () => {
    expect(parseHeaderOption("  X-Api-Token :  a:b:c  ")).toEqual({ name: "X-Api-Token", value: "a:b:c" });
  });

  test("allows an empty value and an Authorization header", () => {
    expect(parseHeaderOption("X-Empty:")).toEqual({ name: "X-Empty", value: "" });
    expect(parseHeaderOption("Authorization: Bearer t0ken")).toEqual({ name: "Authorization", value: "Bearer t0ken" });
  });

  test.each([
    ["X-Api-Token", '--header must be "Name: value"'],
    [": value", "isn't a valid header name"],
    ["X Api: value", "isn't a valid header name"],
    ["Host: example.com", "can't set Host"],
    ["content-length: 3", "can't set content-length"],
    ["Connection: close", "can't set Connection"],
    ["Transfer-Encoding: chunked", "can't set Transfer-Encoding"],
    ["Proxy-Authorization: Basic x", "can't set Proxy-Authorization"],
    ["X-Token: a\r\nX-Evil: 1", "can't contain line breaks"],
    ["X-Token: a\nb", "can't contain line breaks"],
    ["X-Token: a\0b", "can't contain line breaks"],
    ["X-Token: secret\r\n", "can't contain line breaks"],
    ["X-Token: \nsecret", "can't contain line breaks"],
    ["\nX-Token: secret", "can't contain line breaks"],
    ["X-Token: ✓", "isn't a valid header value"],
  ])("rejects %j", (raw, message) => {
    expect(() => parseHeaderOption(raw)).toThrow(message);
  });

  test("never echoes the value in an error", () => {
    expect(() => parseHeaderOption("X-Token: s3cret\nmore")).not.toThrow("s3cret");
  });
});

describe("collectHeaderOption", () => {
  test("collects repeated values in order", () => {
    expect(collectHeaderOption("B: 2", collectHeaderOption("A: 1", undefined))).toEqual(["A: 1", "B: 2"]);
  });
});

function setTerminal(isTTY: boolean): void {
  Object.defineProperty(process.stdin, "isTTY", { value: isTTY, configurable: true });
  Object.defineProperty(process.stdout, "isTTY", { value: isTTY, configurable: true });
}

describe("resolveHandlerHeaders", () => {
  const stdinTTY = process.stdin.isTTY;
  const stdoutTTY = process.stdout.isTTY;

  afterEach(() => {
    __resetPromptsForTest();
    Object.defineProperty(process.stdin, "isTTY", { value: stdinTTY, configurable: true });
    Object.defineProperty(process.stdout, "isTTY", { value: stdoutTTY, configurable: true });
  });

  test("is empty when nothing is given", async () => {
    expect(entries(await resolveHandlerHeaders({ env: {} }))).toEqual({});
  });

  test("--basic-auth user:password", async () => {
    const headers = await resolveHandlerHeaders({ basicAuth: "dev:p@ss:word", env: {} });
    expect(entries(headers)).toEqual({ authorization: basic("dev:p@ss:word") });
  });

  test("--basic-auth :password and user: keep the empty part", async () => {
    expect((await resolveHandlerHeaders({ basicAuth: ":pw", env: {} })).get("authorization")).toBe(basic(":pw"));
    expect((await resolveHandlerHeaders({ basicAuth: "dev:", env: {} })).get("authorization")).toBe(basic("dev:"));
  });

  test("rejects an empty --basic-auth", async () => {
    await expect(resolveHandlerHeaders({ basicAuth: "", env: {} })).rejects.toThrow("--basic-auth needs a username");
  });

  test("asks for a missing password", async () => {
    const asked: string[] = [];
    const headers = await resolveHandlerHeaders({
      basicAuth: "dev",
      env: {},
      askPassword: async (user) => {
        asked.push(user);
        return "typed";
      },
    });
    expect(asked).toEqual(["dev"]);
    expect(headers.get("authorization")).toBe(basic("dev:typed"));
  });

  test("without a terminal, points to the environment variable", async () => {
    const failure = resolveHandlerHeaders({ basicAuth: "dev", env: {}, askPassword: async () => undefined });
    await expect(failure).rejects.toThrow("there's no terminal to ask for it");
    await expect(
      resolveHandlerHeaders({ basicAuth: "dev", env: {}, askPassword: async () => undefined }),
    ).rejects.toThrow(`${BASIC_AUTH_ENV}=dev:<password>`);
  });

  test("the default prompt asks with a hidden password field", async () => {
    const messages: string[] = [];
    setTerminal(true);
    __setPromptsForTest({
      password: (async (opts: { message: string }) => {
        messages.push(opts.message);
        return "hidden";
      }) as never,
    });
    const headers = await resolveHandlerHeaders({ basicAuth: "dev", env: {} });
    expect(messages).toEqual(["Basic auth password for dev"]);
    expect(headers.get("authorization")).toBe(basic("dev:hidden"));
  });

  test("the default prompt reports a cancel", async () => {
    const cancel = Symbol("cancel");
    setTerminal(true);
    __setPromptsForTest({
      password: (async () => cancel) as never,
      isCancel: ((value: unknown) => value === cancel) as never,
    });
    await expect(resolveHandlerHeaders({ basicAuth: "dev", env: {} })).rejects.toBeInstanceOf(PromptCancelledError);
  });

  test("the default prompt gives up without a terminal", async () => {
    setTerminal(false);
    await expect(resolveHandlerHeaders({ basicAuth: "dev", env: {} })).rejects.toThrow("no terminal");
  });

  test("uses credentials taken from --forward-to", async () => {
    const headers = await resolveHandlerHeaders({ urlCredentials: { username: "dev", password: "pw" }, env: {} });
    expect(headers.get("authorization")).toBe(basic("dev:pw"));
  });

  test(`uses ${BASIC_AUTH_ENV} when nothing else sets Authorization`, async () => {
    const headers = await resolveHandlerHeaders({ env: { [BASIC_AUTH_ENV]: "dev:pw" } });
    expect(headers.get("authorization")).toBe(basic("dev:pw"));
  });

  test(`${BASIC_AUTH_ENV} must be user:password`, async () => {
    await expect(resolveHandlerHeaders({ env: { [BASIC_AUTH_ENV]: "dev" } })).rejects.toThrow(
      `${BASIC_AUTH_ENV} must be username:password.`,
    );
  });

  test(`--basic-auth, URL credentials and -H Authorization win over ${BASIC_AUTH_ENV}`, async () => {
    const env = { [BASIC_AUTH_ENV]: "env:env" };
    expect((await resolveHandlerHeaders({ basicAuth: "flag:flag", env })).get("authorization")).toBe(basic("flag:flag"));
    expect(
      (await resolveHandlerHeaders({ urlCredentials: { username: "url", password: "url" }, env })).get("authorization"),
    ).toBe(basic("url:url"));
    expect((await resolveHandlerHeaders({ headers: ["Authorization: Bearer t"], env })).get("authorization")).toBe(
      "Bearer t",
    );
  });

  test("--basic-auth and -H Authorization win over credentials in --forward-to, with no message about them", async () => {
    const urlCredentials = { username: "url", password: "url" };
    expect((await resolveHandlerHeaders({ basicAuth: "dev:pw", urlCredentials, env: {} })).get("authorization")).toBe(
      basic("dev:pw"),
    );
    expect(
      (await resolveHandlerHeaders({ headers: ["Authorization: Bearer t"], urlCredentials, env: {} })).get("authorization"),
    ).toBe("Bearer t");
  });

  test("refuses -H Authorization together with --basic-auth, without mentioning the URL", async () => {
    const failure = resolveHandlerHeaders({ basicAuth: "dev:pw", headers: ["authorization: x"], env: {} });
    await expect(failure).rejects.toThrow(`--header "Authorization: …" can't be combined with --basic-auth. Use one.`);
  });

  test("checks -H values before asking for a password", async () => {
    let asked = false;
    await expect(
      resolveHandlerHeaders({
        basicAuth: "dev",
        headers: ["Host: x"],
        env: {},
        askPassword: async () => {
          asked = true;
          return "pw";
        },
      }),
    ).rejects.toThrow("can't set Host");
    expect(asked).toBe(false);
  });

  test("applies -H after Basic auth; a repeated name keeps the last value", async () => {
    const headers = await resolveHandlerHeaders({
      basicAuth: "dev:pw",
      headers: ["X-Tenant: a", "x-tenant: b", "X-Other: c"],
      env: {},
    });
    expect(entries(headers)).toEqual({ authorization: basic("dev:pw"), "x-tenant": "b", "x-other": "c" });
  });
});

describe("applyHandlerHeaders", () => {
  test("adds the delivery User-Agent", () => {
    const target = new Headers({ "content-type": "application/json" });
    applyHandlerHeaders(target);
    expect(entries(target)).toEqual({ "content-type": "application/json", "user-agent": WEBHOOK_USER_AGENT });
  });

  test("keeps a User-Agent the request already has", () => {
    const target = new Headers({ "user-agent": "relay" });
    applyHandlerHeaders(target);
    expect(target.get("user-agent")).toBe("relay");
  });

  test("extra headers replace headers of the same name, User-Agent included", () => {
    const target = new Headers({ "content-type": "application/json", "x-chargebee-event-type": "a" });
    applyHandlerHeaders(target, new Headers({ "User-Agent": "mine", "X-Chargebee-Event-Type": "b", Authorization: "x" }));
    expect(entries(target)).toEqual({
      "content-type": "application/json",
      "x-chargebee-event-type": "b",
      "user-agent": "mine",
      authorization: "x",
    });
  });
});
