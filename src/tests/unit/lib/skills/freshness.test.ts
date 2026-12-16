import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  outdatedSkillAgents,
  refreshGlobalSkills,
  skillState,
  staleSkillHint,
} from "../../../../lib/skills/freshness.js";
import { embeddedSkillFiles, installSkill, skillContentHash, skillInstallPath } from "../../../../lib/skills/index.js";

const agentEnv = ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME"] as const;

/** Make an install look like an older CLI wrote it: older text, matching (or no) fingerprint. */
function ageInstall(dir: string, opts: { withHash: boolean }) {
  const skill = join(dir, "SKILL.md");
  writeFileSync(skill, `${readFileSync(skill, "utf-8")}\nRun chargebee configure status.\n`);
  const meta = JSON.parse(readFileSync(join(dir, ".skill-meta.json"), "utf-8")) as Record<string, unknown>;
  if (opts.withHash) {
    meta.contentHash = skillContentHash(
      embeddedSkillFiles().map(([rel]) => [rel, readFileSync(join(dir, rel), "utf-8")] as const),
    );
  } else {
    delete meta.contentHash;
  }
  writeFileSync(join(dir, ".skill-meta.json"), JSON.stringify(meta));
}

describe("skill freshness", () => {
  const previous = Object.fromEntries(agentEnv.map((k) => [k, process.env[k]]));
  let root: string;
  let home: string;
  let project: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "cb-skill-fresh-"));
    home = join(root, "home");
    project = join(root, "app");
    mkdirSync(home, { recursive: true });
    mkdirSync(project, { recursive: true });
    for (const k of agentEnv) delete process.env[k];
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    for (const k of agentEnv) {
      if (previous[k] === undefined) delete process.env[k];
      else process.env[k] = previous[k];
    }
  });

  it("records a content fingerprint and reads a fresh install as current", async () => {
    const { installPath } = await installSkill(project, "cursor", true);
    const meta = JSON.parse(readFileSync(join(installPath, ".skill-meta.json"), "utf-8"));
    expect(meta.contentHash).toBe(skillContentHash(embeddedSkillFiles()));
    expect(meta.contentHash).toMatch(/^[0-9a-f]{16}$/);
    expect(skillState(installPath)).toBe("current");
  });

  it("tells old copies from edited ones, and leaves other people's alone", async () => {
    const { installPath } = await installSkill(project, "cursor", true);
    ageInstall(installPath, { withHash: true });
    expect(skillState(installPath)).toBe("outdated");

    writeFileSync(join(installPath, "references", "workflows.md"), "my own notes\n");
    expect(skillState(installPath)).toBe("edited");

    ageInstall(installPath, { withHash: false }); // written before fingerprints existed
    expect(skillState(installPath)).toBe("outdated");

    writeFileSync(join(installPath, ".skill-meta.json"), JSON.stringify({ name: "chargebee-cli", source: "marketplace" }));
    expect(skillState(installPath)).toBe("foreign");
    writeFileSync(join(installPath, ".skill-meta.json"), "not json");
    expect(skillState(installPath)).toBeNull();
    expect(skillState(join(root, "nowhere"))).toBeNull();
  });

  it("records the files it wrote, and treats a file someone added as an edit", async () => {
    const { installPath } = await installSkill(project, "cursor", true);
    const meta = JSON.parse(readFileSync(join(installPath, ".skill-meta.json"), "utf-8"));
    expect(meta.files).toEqual(embeddedSkillFiles().map(([rel]) => rel));

    ageInstall(installPath, { withHash: true });
    writeFileSync(join(installPath, "references", "local-notes.md"), "my notes\n");
    expect(skillState(installPath)).toBe("edited");
  });

  it("still refreshes an untouched copy after the shipped file set changes", async () => {
    const { installPath } = await installSkill(home, "claude-code", true, true);
    // An older CLI that shipped one file fewer, and one file this CLI no longer ships.
    const shipped = embeddedSkillFiles().map(([rel]) => rel);
    const older = [...shipped.filter((rel) => rel !== "references/feedback.md"), "references/retired.md"];
    rmSync(join(installPath, "references", "feedback.md"));
    writeFileSync(join(installPath, "references", "retired.md"), "old reference\n");
    writeFileSync(join(installPath, "SKILL.md"), "older skill text\n");
    const metaPath = join(installPath, ".skill-meta.json");
    const meta = JSON.parse(readFileSync(metaPath, "utf-8")) as Record<string, unknown>;
    meta.files = older;
    meta.contentHash = skillContentHash(older.map((rel) => [rel, readFileSync(join(installPath, rel), "utf-8")] as const));
    writeFileSync(metaPath, JSON.stringify(meta));
    expect(skillState(installPath)).toBe("outdated");

    const [r] = await refreshGlobalSkills(home);
    expect(r.status).toBe("updated");
    expect(skillState(installPath)).toBe("current");
  });

  it("leaves a copy holding someone's own file alone when refreshing", async () => {
    const claude = (await installSkill(home, "claude-code", true, true)).installPath;
    ageInstall(claude, { withHash: true });
    writeFileSync(join(claude, "references", "local-notes.md"), "my notes\n");
    const [r] = await refreshGlobalSkills(home);
    expect(r.status).toBe("edited");
    expect(readFileSync(join(claude, "references", "local-notes.md"), "utf-8")).toBe("my notes\n");
  });

  it("refreshes only old global copies, once per real directory", async () => {
    const claude = (await installSkill(home, "claude-code", true, true)).installPath;
    const cursor = (await installSkill(home, "cursor", true, true)).installPath;
    const codex = (await installSkill(home, "codex", true, true)).installPath;
    ageInstall(claude, { withHash: true });
    ageInstall(codex, { withHash: true });
    writeFileSync(join(codex, "SKILL.md"), "edited by hand\n");
    const projectCopy = (await installSkill(project, "cursor", true)).installPath;
    ageInstall(projectCopy, { withHash: true });

    const result = await refreshGlobalSkills(home);
    const byAgent = Object.fromEntries(result.map((r) => [r.agent, r.status]));
    expect(byAgent).toMatchObject({ "claude-code": "updated", cursor: "current", codex: "edited" });
    expect(skillState(claude)).toBe("current");
    expect(skillState(cursor)).toBe("current");
    expect(readFileSync(join(codex, "SKILL.md"), "utf-8")).toBe("edited by hand\n");
    expect(skillState(projectCopy)).toBe("outdated"); // project copies are never touched by an update

    // Universal shares Codex's folder only in projects; globally each agent has its own.
    expect(new Set(result.map((r) => r.path)).size).toBe(result.length);
    expect(await refreshGlobalSkills(join(root, "empty-home"))).toEqual([]);
  });

  // A read-only skills folder makes the swap fail; permissions don't bind root or Windows.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("reports a failed refresh without throwing", async () => {
    const claude = (await installSkill(home, "claude-code", true, true)).installPath;
    ageInstall(claude, { withHash: true });
    const { chmodSync } = await import("node:fs");
    const parent = join(claude, "..");
    chmodSync(parent, 0o500);
    try {
      const [r] = await refreshGlobalSkills(home);
      expect(r.status).toBe("failed");
      expect(r.error).toBeTruthy();
    } finally {
      chmodSync(parent, 0o700);
    }
  });

  // A folder nobody can read; permissions don't bind root or Windows.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "leaves a copy it can't read in full alone, and still refreshes the others",
    async () => {
      const claude = (await installSkill(home, "claude-code", true, true)).installPath;
      const cursor = (await installSkill(home, "cursor", true, true)).installPath;
      ageInstall(claude, { withHash: true });
      ageInstall(cursor, { withHash: true });
      const locked = join(claude, "references", "private");
      mkdirSync(locked);
      const { chmodSync } = await import("node:fs");
      chmodSync(locked, 0o000);
      try {
        expect(skillState(claude)).toBe("edited");
        const byAgent = Object.fromEntries((await refreshGlobalSkills(home)).map((r) => [r.agent, r.status]));
        expect(byAgent).toMatchObject({ "claude-code": "edited", cursor: "updated" });
        expect(skillState(cursor)).toBe("current");
      } finally {
        chmodSync(locked, 0o700);
      }
    },
  );

  it("names the agents whose copy is old, for this project and globally", async () => {
    expect(outdatedSkillAgents(project, home)).toEqual([]);
    expect(staleSkillHint()).toBe(staleSkillHint()); // never throws

    const projectCopy = (await installSkill(project, "cursor", true)).installPath;
    ageInstall(projectCopy, { withHash: true });
    const globalCopy = (await installSkill(home, "claude-code", true, true)).installPath;
    ageInstall(globalCopy, { withHash: false });
    expect(outdatedSkillAgents(project, home).sort()).toEqual(["claude-code", "cursor"]);
    expect(skillInstallPath(project, "cursor")).toBe(projectCopy);
  });

  it("hints with the agent names when the current project or home has an old copy", async () => {
    const previousHome = process.env.HOME;
    const previousCwd = process.cwd();
    process.env.HOME = home;
    process.chdir(project);
    try {
      expect(staleSkillHint()).toBe("");
      ageInstall((await installSkill(project, "cursor", true)).installPath, { withHash: true });
      ageInstall((await installSkill(home, "claude-code", true, true)).installPath, { withHash: true });
      const hint = staleSkillHint();
      expect(hint).toContain("Cursor");
      expect(hint).toContain("Claude Code");
      expect(hint).toContain("chargebee skills update");
    } finally {
      process.chdir(previousCwd);
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }
  });
});
