import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { atomicWrite, backupOnce, upsertOwnedLine } from "../../../lib/shell-profile.js";

// POSIX modes and symlinks; Windows has neither in this form.
const posix = process.platform !== "win32";
const LINE = "echo hi  # mark";
const isOwned = (l: string) => l.includes("# mark");
const modeOf = (file: string) => statSync(file).mode & 0o777;

let root: string;
let home: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cb-shell-profile-"));
  home = join(root, "home");
  mkdirSync(home);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe.if(posix)("a symlinked startup file", () => {
  let dotfile: string;
  let link: string;

  beforeEach(() => {
    mkdirSync(join(root, "dotfiles"));
    dotfile = join(root, "dotfiles", "zshrc");
    writeFileSync(dotfile, "export A=1\n");
    chmodSync(dotfile, 0o600);
    link = join(home, ".zshrc");
    symlinkSync("../dotfiles/zshrc", link);
  });

  it("is edited through the link, which stays a link", async () => {
    expect(await upsertOwnedLine(link, isOwned, LINE)).toBe("added");

    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe("../dotfiles/zshrc");
    expect(readFileSync(dotfile, "utf8")).toBe(`export A=1\n${LINE}\n`);
    expect(modeOf(dotfile)).toBe(0o600);
    expect(readdirSync(join(root, "dotfiles"))).toEqual(["zshrc"]);
  });

  it("keeps the backup next to the link", async () => {
    await upsertOwnedLine(link, isOwned, LINE);
    expect(readFileSync(`${link}.chargebee-cli.bak`, "utf8")).toBe("export A=1\n");
  });

  it("refuses a link to a missing file, leaving the link alone", async () => {
    rmSync(dotfile);
    await expect(upsertOwnedLine(link, isOwned, LINE)).rejects.toThrow(
      `${link} is a link to ../dotfiles/zshrc, which does not exist.`,
    );
    expect(readlinkSync(link)).toBe("../dotfiles/zshrc");
    expect(readdirSync(home)).toEqual([".zshrc"]);
    expect(readdirSync(join(root, "dotfiles"))).toEqual([]);
  });
});

describe.if(posix)("copies of a startup file are never readable by others", () => {
  it("writes the backup owner-only, whatever the original's mode", async () => {
    const rc = join(home, ".bashrc");
    writeFileSync(rc, "export TOKEN=secret\n");
    chmodSync(rc, 0o644);

    await upsertOwnedLine(rc, isOwned, LINE);

    expect(modeOf(`${rc}.chargebee-cli.bak`)).toBe(0o600);
    expect(modeOf(rc)).toBe(0o644);
  });

  it("keeps the first backup on later edits", async () => {
    const rc = join(home, ".bashrc");
    writeFileSync(rc, "first\n");
    await backupOnce(rc, "first\n");
    await backupOnce(rc, "second\n");
    expect(readFileSync(`${rc}.chargebee-cli.bak`, "utf8")).toBe("first\n");
  });

  it("drops a backup whose write failed partway, so the next run writes a whole one", async () => {
    const rc = join(home, ".bashrc");
    const content = "export A=1\n".repeat(100);
    const realOpen = fsPromises.open;
    // As when the disk fills up: the file is created, half written, then the write fails.
    const failing = spyOn(fsPromises, "open").mockImplementationOnce(async (path, flags, mode) => {
      const handle = await realOpen(path, flags, mode);
      handle.writeFile = async () => {
        writeFileSync(String(path), content.slice(0, 500));
        throw Object.assign(new Error("EFBIG: file too large"), { code: "EFBIG" });
      };
      return handle;
    });
    try {
      await expect(backupOnce(rc, content)).rejects.toThrow("EFBIG");
    } finally {
      failing.mockRestore();
    }
    expect(readdirSync(home)).toEqual([]);

    await backupOnce(rc, content);
    expect(readFileSync(`${rc}.chargebee-cli.bak`, "utf8")).toBe(content);
  });

  it("keeps an existing backup when opening fails for another reason (EMFILE comes before EEXIST)", async () => {
    const rc = join(home, ".bashrc");
    writeFileSync(`${rc}.chargebee-cli.bak`, "original\n");
    const failing = spyOn(fsPromises, "open").mockImplementationOnce(async () => {
      throw Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE" });
    });
    try {
      await expect(backupOnce(rc, "new\n")).rejects.toThrow("EMFILE");
    } finally {
      failing.mockRestore();
    }
    expect(readFileSync(`${rc}.chargebee-cli.bak`, "utf8")).toBe("original\n");
  });

  it("reports a backup it cannot write", async () => {
    await expect(backupOnce(join(home, "missing-dir", ".bashrc"), "x")).rejects.toThrow("ENOENT");
  });

  it("gives a new file the default mode", async () => {
    const file = join(home, ".config", "new.ps1");
    await atomicWrite(file, "x\n");
    expect(modeOf(file)).toBe(0o666 & ~process.umask());
  });

  it("removes its temporary copy when the write fails", async () => {
    const target = join(home, "a-directory");
    mkdirSync(target);
    await expect(atomicWrite(target, "x\n")).rejects.toThrow();
    expect(readdirSync(home)).toEqual(["a-directory"]);
  });
});
