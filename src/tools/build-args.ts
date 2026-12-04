/**
 * Arguments for `bun build --compile`, shared by `build.ts` and its tests.
 *
 * `--compile-exec-argv=--use-system-ca` makes the standalone binary trust the
 * operating system's certificate store (macOS Keychain, Windows certificate
 * store, the Linux system bundle) in addition to Bun's bundled roots. A local
 * development CA that the OS already trusts (mkcert, Valet, a corporate root)
 * then works without `NODE_EXTRA_CA_CERTS`. It applies to every connection the
 * binary makes, not only forwards. The npm build runs on Node and is unaffected.
 */
export const RUNTIME_ARGS = ["--use-system-ca"] as const;

export function compileArgs(opts: { outfile: string; version: string; target?: string }): string[] {
  const { outfile, version, target } = opts;
  return [
    "build",
    "--compile",
    "--minify",
    "src/index.ts",
    "--outfile",
    outfile,
    ...RUNTIME_ARGS.map((arg) => `--compile-exec-argv=${arg}`),
    "--define",
    `process.env.VERSION='${version}'`,
    ...(target?.startsWith("bun-linux-")
      ? ["--define", `process.env.CHARGEBEE_CLI_LIBC='${target.endsWith("-musl") ? "musl" : "glibc"}'`]
      : []),
    ...(target ? [`--target=${target}`] : []),
  ];
}
