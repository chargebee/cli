import { DEFAULT_ALIAS_NAME } from "../alias.js";
import type { SHELLS } from "./resolve.js";
import bash from "./shells/chargebee.bash" with { type: "text" };
import fish from "./shells/chargebee.fish" with { type: "text" };
import powershell from "./shells/chargebee.ps1" with { type: "text" };
import zsh from "./shells/chargebee.zsh" with { type: "text" };

export type Shell = (typeof SHELLS)[number];

/**
 * Completion script for `shell`. Each script asks `chargebee complete -- <words>`
 * on every Tab, so it never goes stale.
 *
 * zsh, fish and PowerShell are cobra's scripts (Apache-2.0, see
 * THIRD_PARTY_NOTICES.txt) with our changes marked "Chargebee:". bash is our
 * own: cobra's and tab's need the bash-completion package, which stock macOS
 * bash lacks.
 *
 * The default `cb` alias gets the same completion; zsh expands aliases itself.
 */
export function completionScript(shell: Shell): string {
  const alias = DEFAULT_ALIAS_NAME;
  switch (shell) {
    case "bash":
      return `${bash}complete -o nospace -F __chargebee_complete ${alias}\n`;
    case "fish":
      return `${fish}complete -c ${alias} --wraps chargebee\n`;
    case "powershell":
      return `${powershell}Register-ArgumentCompleter -CommandName '${alias}' -ScriptBlock \${__chargebeeCompleterBlock}\n`;
    case "zsh":
      return zsh;
  }
}
