import { afterEach, describe, expect, it } from "bun:test";

import { __setStdinSource, readStdinText } from "../../../lib/stdin.js";

describe("readStdinText", () => {
  afterEach(() => __setStdinSource(null));

  it("joins string and Buffer chunks as UTF-8", async () => {
    __setStdinSource(async function* () {
      yield "when using `listen`, ";
      yield Buffer.from("I get ✗ Error: x", "utf8");
    });
    expect(await readStdinText()).toBe("when using `listen`, I get ✗ Error: x");
  });

  it("returns an empty string for empty input", async () => {
    __setStdinSource(async function* () {});
    expect(await readStdinText()).toBe("");
  });
});
