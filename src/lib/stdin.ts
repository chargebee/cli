/** Reads all of stdin as UTF-8 text. Shared by `-` JSON params and `feedback -`. */

let stdinSource: (() => AsyncIterable<Buffer | string>) | null = null;

/** Test hook. Pass null to restore reading process.stdin. */
export function __setStdinSource(source: (() => AsyncIterable<Buffer | string>) | null): void {
  stdinSource = source;
}

/** Read stdin to EOF and return it as UTF-8 text. */
export async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stdinSource ? stdinSource() : process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}
