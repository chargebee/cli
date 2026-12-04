import { describe, expect, test } from "bun:test";

import { compileArgs, RUNTIME_ARGS } from "../../../tools/build-args.js";

describe("compileArgs", () => {
  test("bakes --use-system-ca into the binary, and nothing else that weakens TLS", () => {
    expect(RUNTIME_ARGS).toEqual(["--use-system-ca"]);
    const args = compileArgs({ outfile: "chargebee-cli", version: "1.2.3" });
    expect(args.filter((a) => a.startsWith("--compile-exec-argv"))).toEqual(["--compile-exec-argv=--use-system-ca"]);
    expect(args.join(" ")).not.toMatch(/tls-reject|reject-unauthorized|insecure/i);
  });

  test("builds for the host by default", () => {
    expect(compileArgs({ outfile: "chargebee-cli", version: "1.2.3" })).toEqual([
      "build", "--compile", "--minify", "src/index.ts", "--outfile", "chargebee-cli",
      "--compile-exec-argv=--use-system-ca",
      "--define", "process.env.VERSION='1.2.3'",
    ]);
  });

  test("adds the target, and the libc for Linux targets", () => {
    const musl = compileArgs({ outfile: "dist/x", version: "1.2.3", target: "bun-linux-x64-musl" });
    expect(musl.slice(-3)).toEqual(["--define", "process.env.CHARGEBEE_CLI_LIBC='musl'", "--target=bun-linux-x64-musl"]);
    const glibc = compileArgs({ outfile: "dist/x", version: "1.2.3", target: "bun-linux-arm64" });
    expect(glibc).toContain("process.env.CHARGEBEE_CLI_LIBC='glibc'");
    const windows = compileArgs({ outfile: "dist/x.exe", version: "1.2.3", target: "bun-windows-x64" });
    expect(windows.join(" ")).not.toContain("CHARGEBEE_CLI_LIBC");
    expect(windows.at(-1)).toBe("--target=bun-windows-x64");
    expect(windows).toContain("--compile-exec-argv=--use-system-ca");
  });
});
