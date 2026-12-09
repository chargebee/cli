/** One suggestion: printed as `value<TAB>description`. */
export interface Candidate {
  value: string;
  description?: string;
}

/**
 * Bit flags the shell scripts read from the last `:<n>` line (cobra's
 * protocol).
 */
export const Directive = {
  Error: 1,
  NoSpace: 2,
  NoFileComp: 4,
  FilterFileExt: 8,
  FilterDirs: 16,
  KeepOrder: 32,
} as const;

export interface CompletionResult {
  candidates: Candidate[];
  directive: number;
}
