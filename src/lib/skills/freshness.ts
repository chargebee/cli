import { existsSync, readdirSync, readFileSync, type Dirent } from "node:fs";
import { realpath } from "node:fs/promises";
import { join, relative, sep } from "node:path";

import { userHome } from "../config/user-home.js";
import {
  AGENT_CONFIGS,
  embeddedSkillFiles,
  findInstalledSkills,
  reinstallSkill,
  skillContentHash,
  skillInstallPath,
  type Agent,
  type InstalledLocation,
} from "./index.js";

/**
 * Installed skills are copies: they stay as they were when `skills add` ran.
 * An old copy keeps teaching commands a newer CLI no longer has, so updates
 * refresh the copies the CLI wrote, and errors point at an old copy.
 *
 * - `current`: same text as this CLI ships.
 * - `outdated`: written by an older CLI and not edited since.
 * - `edited`: changed by hand after install, or holding files the CLI didn't write;
 *   never overwritten automatically.
 * - `foreign`: not written by this CLI (no `source: embedded`); left alone.
 */
export type SkillState = "current" | "outdated" | "edited" | "foreign";

interface SkillMeta {
  source?: unknown;
  contentHash?: unknown;
  files?: unknown;
}

function readMeta(dir: string): SkillMeta | null {
  try {
    const meta = JSON.parse(readFileSync(join(dir, ".skill-meta.json"), "utf-8")) as unknown;
    return meta && typeof meta === "object" ? (meta as SkillMeta) : null;
  } catch {
    return null;
  }
}

/**
 * The files the CLI wrote into the copy, as recorded at install. Copies from
 * before the list existed fall back to today's set; no shipped file has been
 * removed or renamed since the skill was introduced.
 */
function installedFiles(meta: SkillMeta): string[] {
  const files = meta.files;
  if (Array.isArray(files) && files.every((f) => typeof f === "string")) return files as string[];
  return embeddedSkillFiles().map(([relPath]) => relPath);
}

/** Fingerprint of the listed files as they are on disk now (a missing file counts as empty). */
function hashOnDisk(dir: string, relPaths: readonly string[]): string {
  return skillContentHash(
    relPaths.map((relPath) => {
      try {
        return [relPath, readFileSync(join(dir, relPath), "utf-8")] as const;
      } catch {
        return [relPath, ""] as const;
      }
    }),
  );
}

/**
 * Files in the copy besides the listed ones and the metadata: someone else's,
 * kept by never replacing the copy. A copy that can't be read in full counts
 * as having them, since what can't be seen can't be safely deleted.
 */
function hasAddedFiles(dir: string, relPaths: readonly string[]): boolean {
  const known = new Set([...relPaths, ".skill-meta.json"]);
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { recursive: true, withFileTypes: true });
  } catch {
    return true;
  }
  return entries.some((entry) => {
    if (entry.isDirectory()) return false;
    const rel = relative(dir, join(entry.parentPath, entry.name)).split(sep).join("/");
    return !known.has(rel);
  });
}

/** State of the skill installed in `dir`, or null when there is none. */
export function skillState(dir: string): SkillState | null {
  const meta = readMeta(dir);
  if (!meta) return null;
  if (meta.source !== "embedded") return "foreign";
  const files = installedFiles(meta);
  if (hasAddedFiles(dir, files)) return "edited";
  const shipped = embeddedSkillFiles();
  const sameSet = files.length === shipped.length && shipped.every(([relPath], i) => files[i] === relPath);
  if (sameSet && hashOnDisk(dir, files) === skillContentHash(shipped)) return "current";
  // Copies from before the fingerprint existed can't show edits; treat them as ours.
  if (typeof meta.contentHash === "string" && meta.contentHash !== hashOnDisk(dir, files)) return "edited";
  return "outdated";
}

export interface SkillRefresh {
  agent: Agent;
  path: string;
  status: "updated" | "current" | "edited" | "foreign" | "failed";
  error?: string;
}

/**
 * Refresh global installs written by an older CLI. Run by `chargebee update`,
 * the installers and npm's postinstall with the newly installed CLI. Project
 * installs are left alone: an update can't find them, and they may be committed.
 */
export async function refreshGlobalSkills(home = userHome()): Promise<SkillRefresh[]> {
  const out: SkillRefresh[] = [];
  const seen = new Set<string>();
  for (const location of await findInstalledSkills([home], true)) {
    const path = skillInstallPath(location.projectDir, location.agent, true);
    let real: string;
    try {
      real = await realpath(path);
    } catch {
      real = path;
    }
    if (seen.has(real)) continue;
    seen.add(real);
    out.push(await refreshOne(location, path));
  }
  return out;
}

async function refreshOne(location: InstalledLocation, path: string): Promise<SkillRefresh> {
  const base = { agent: location.agent, path };
  try {
    // Inside the try: one unreadable copy reports `failed` and the others still refresh.
    const state = skillState(path);
    if (state !== "outdated") return { ...base, status: state ?? "foreign" };
    await reinstallSkill(location.projectDir, location.agent, undefined, true);
    return { ...base, status: "updated" };
  } catch (err) {
    return { ...base, status: "failed", error: err instanceof Error ? err.message : String(err) };
  }
}

/** Old copies the current command could be following: in this project, then global. */
export function outdatedSkillAgents(cwd = process.cwd(), home = userHome()): Agent[] {
  const agents = new Set<Agent>();
  for (const [projectDir, global] of [[cwd, false], [home, true]] as const) {
    for (const agent of Object.keys(AGENT_CONFIGS) as Agent[]) {
      const dir = skillInstallPath(projectDir, agent, global);
      if (existsSync(dir) && skillState(dir) === "outdated") agents.add(agent);
    }
  }
  return [...agents];
}

/**
 * One line for an unknown-command or unknown-option error when an installed
 * skill is older than this CLI: the likeliest reason an agent typed a command
 * that doesn't exist. Empty when there is nothing to say; never throws.
 */
export function staleSkillHint(): string {
  try {
    const agents = outdatedSkillAgents();
    if (!agents.length) return "";
    const names = [...new Set(agents.map((a) => AGENT_CONFIGS[a].name))].join(", ");
    return `Your installed Chargebee CLI skill (${names}) is older than this CLI and may name commands that no longer exist. Refresh it: chargebee skills update\n`;
  } catch {
    return "";
  }
}
