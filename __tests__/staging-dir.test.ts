import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  chmodSync, closeSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  renameSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync,
} from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  DEFAULT_MAX_FILE_BYTES, MARKER_FILE, STALE_FILE_AGE_MS, StagingDir, defaultStagingDir, scheduleStaleCleanup,
} from "../src/staging-dir.js";

const posix = process.platform !== "win32";
// Subfolders are only cleaned up where /proc lets them be reached safely.
const hasProc = existsSync("/proc/self/fd");
// Where the tests start, as the proxy does: beforeEach then moves into a staging directory.
const startDir = process.cwd();

let root: string;
let secret: string;
let staging: StagingDir;

/** Opens a staged file, reads it and closes it, as the interceptor does. */
function readStaged(name: string): string | undefined {
  const file = staging.openFile(name);
  if (!file) {
    return undefined;
  }
  try {
    return readFileSync(file.fd, "utf8");
  } finally {
    closeSync(file.fd);
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mcp-file-proxy-staging-"));
  // Stands in for a file the agent cannot read, such as ~/.ssh/id_rsa.
  secret = join(root, "secret");
  writeFileSync(secret, "PRIVATE KEY");
  staging = StagingDir.open(join(root, "staging"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("StagingDir.open", () => {
  it.runIf(posix)("creates the directory readable and writable only by its owner", () => {
    expect(statSync(staging.path).mode & 0o777).toBe(0o700);
  });

  it("uses a per-user folder in the temp directory by default", () => {
    expect(defaultStagingDir()).toMatch(/mcp-file-proxy-files(-\d+)?$/);
  });

  it.runIf(posix)("refuses a staging directory that is a symbolic link", () => {
    const link = join(root, "link");
    symlinkSync(root, link);

    expect(() => StagingDir.open(link)).toThrow("is not a directory (a symbolic link is not accepted)");
  });

  it("makes the staging directory the working directory", () => {
    expect(statSync(".").ino).toBe(statSync(staging.path).ino);
  });

  it("leaves an earlier staging directory unusable once another is opened", () => {
    writeFileSync(join(staging.path, "file"), "x");
    StagingDir.open(join(root, "other"));

    expect(() => staging.openFile("file")).toThrow("is no longer the staging directory");
    expect(() => staging.removeStale()).toThrow("is no longer the staging directory");
  });

  it.runIf(posix)("refuses a staging directory that others can write to", () => {
    const shared = join(root, "shared");
    mkdirSync(shared);
    chmodSync(shared, 0o777);

    expect(() => StagingDir.open(shared)).toThrow("is writable by other users");
  });
});

describe("StagingDir.open: a folder used only by the proxy", () => {
  const savedEnv = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR };

  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  it("marks an empty folder as its own", () => {
    expect(readFileSync(join(staging.path, MARKER_FILE), "utf8")).toContain("staging directory of mcp-file-proxy");
  });

  it("accepts a folder it marked earlier, with files in it", () => {
    writeFileSync(join(staging.path, "report.txt"), "x");

    expect(() => StagingDir.open(staging.path)).not.toThrow();
  });

  it("refuses a folder with files in it and no marker", () => {
    const used = join(root, "documents");
    mkdirSync(used, { mode: 0o700 });
    writeFileSync(join(used, "taxes.pdf"), "x");

    expect(() => StagingDir.open(used)).toThrow(/is not empty \(taxes\.pdf\)/);
    expect(existsSync(join(used, MARKER_FILE))).toBe(false);
  });

  it.runIf(posix)("refuses a marker that is a link", () => {
    const dir = join(root, "linked-marker");
    mkdirSync(dir, { mode: 0o700 });
    symlinkSync(secret, join(dir, MARKER_FILE));

    expect(() => StagingDir.open(dir)).toThrow("is not a regular file");
  });

  it.runIf(posix)("refuses the default folder too if it has files and no marker", () => {
    process.env.TMPDIR = root;
    mkdirSync(defaultStagingDir(), { mode: 0o700 });
    writeFileSync(join(defaultStagingDir(), "file.txt"), "x");

    expect(() => StagingDir.open(defaultStagingDir())).toThrow("is not empty (file.txt)");
  });

  it.runIf(posix)("refuses the home folder and folders containing it, even when marked", () => {
    const home = join(root, "home");
    mkdirSync(home, { mode: 0o700 });
    writeFileSync(join(home, MARKER_FILE), "");
    process.env.HOME = home;

    expect(() => StagingDir.open(home)).toThrow("is or contains the home folder");
    expect(() => StagingDir.open(root)).toThrow("is or contains the home folder");
  });

  it("refuses the folder the proxy was started in", () => {
    expect(() => StagingDir.open(startDir)).toThrow("is or contains the folder the proxy was started in");
  });
});

describe("StagingDir.resolveName", () => {
  it("accepts a bare file name", () => {
    expect(staging.resolveName("report.pdf")).toBe("report.pdf");
  });

  it("accepts an absolute path directly inside the directory", () => {
    expect(staging.resolveName(join(staging.path, "report.pdf"))).toBe("report.pdf");
  });

  it.each(["../secret", "sub/file", "sub\\file", ".", "..", "a\0b", MARKER_FILE])("refuses %j", (value) => {
    expect(staging.resolveName(value)).toBeUndefined();
  });

  // The platform is set, not required, so this is also tested where CI runs.
  it("refuses other drives and NTFS streams on Windows", () => {
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      expect(staging.resolveName("D:secret.txt")).toBeUndefined();
      expect(staging.resolveName("report.pdf:hidden")).toBeUndefined();
      expect(staging.resolveName(join(staging.path, "report.pdf:hidden"))).toBeUndefined();
      expect(staging.resolveName(join(staging.path, "report.pdf"))).toBe("report.pdf");
    } finally {
      platform.mockRestore();
    }
  });

  it.runIf(posix)("accepts a colon where it is an ordinary character", () => {
    expect(staging.resolveName("notes 10:30.txt")).toBe("notes 10:30.txt");
  });

  it("names the file an absolute path resolves to, never . or ..", () => {
    expect(staging.resolveName(`${staging.path}/x/sub/..`)).toBe("x");
    expect(staging.resolveName(`${staging.path}/x/.`)).toBe("x");
  });

  it("refuses absolute paths elsewhere, including ones that climb back out", () => {
    expect(staging.resolveName(secret)).toBeUndefined();
    expect(staging.resolveName(join(staging.path, "..", "secret"))).toBeUndefined();
    expect(staging.resolveName(join(staging.path, "sub", "file"))).toBeUndefined();
  });
});

describe("StagingDir.isInSubfolder", () => {
  it("recognises a path in a subfolder, relative or absolute", () => {
    expect(staging.isInSubfolder("photos/cat.jpg")).toBe(true);
    expect(staging.isInSubfolder(join(staging.path, "photos", "cat.jpg"))).toBe(true);
  });

  it("ignores values that are not a path in a subfolder", () => {
    expect(staging.isInSubfolder("cat.jpg")).toBe(false);
    expect(staging.isInSubfolder("../secret")).toBe(false);
    expect(staging.isInSubfolder("photos/../../secret")).toBe(false);
    expect(staging.isInSubfolder(secret)).toBe(false);
  });
});

describe("StagingDir.openFile", () => {
  it("reads a copied file", () => {
    writeFileSync(join(staging.path, "report.txt"), "report");

    expect(readStaged("report.txt")).toBe("report");
  });

  it("returns undefined for a missing file", () => {
    expect(staging.openFile("missing.txt")).toBeUndefined();
  });

  it.runIf(posix)("refuses a symbolic link to a file outside the directory", () => {
    symlinkSync(secret, join(staging.path, "key"));

    expect(() => readStaged("key")).toThrow("is a symbolic link");
  });

  it.runIf(posix)("refuses a hard link to a file outside the directory", () => {
    linkSync(secret, join(staging.path, "key"));

    expect(() => readStaged("key")).toThrow("is a hard link");
  });

  it("defaults the upload limit to 250000 kilobytes", () => {
    expect(DEFAULT_MAX_FILE_BYTES).toBe(256_000_000);
    expect(staging.maxFileBytes).toBe(DEFAULT_MAX_FILE_BYTES);
  });

  it("applies a configured upload limit", () => {
    const small = StagingDir.open(join(root, "small"), 1024);
    writeFileSync(join(small.path, "ok.bin"), Buffer.alloc(1024));
    writeFileSync(join(small.path, "big.bin"), Buffer.alloc(1025));

    closeSync(small.openFile("ok.bin")!.fd);
    expect(() => small.openFile("big.bin")).toThrow("is 1.0 KB, larger than the 1.0 KB upload limit");
  });

  it("accepts a file of exactly the upload limit", () => {
    const path = join(staging.path, "big.bin");
    writeFileSync(path, "");
    truncateSync(path, DEFAULT_MAX_FILE_BYTES); // Sparse, so it takes no disk space.

    const file = staging.openFile("big.bin")!;
    closeSync(file.fd);

    expect(file.size).toBe(DEFAULT_MAX_FILE_BYTES);
  });

  it("refuses a file over the upload limit, before reading it", () => {
    const path = join(staging.path, "huge.bin");
    writeFileSync(path, "");
    truncateSync(path, DEFAULT_MAX_FILE_BYTES + 1);

    expect(() => staging.openFile("huge.bin")).toThrow("larger than the 244.1 MB upload limit");
  });

  it("refuses a directory", () => {
    mkdirSync(join(staging.path, "folder"));

    expect(() => readStaged("folder")).toThrow("is not a regular file");
  });

  it.runIf(posix)("refuses a named pipe without waiting on it", () => {
    execFileSync("mkfifo", [join(staging.path, "pipe")]);

    expect(() => staging.openFile("pipe")).toThrow("is not a regular file");
  });

  it.runIf(posix)("never reads a file elsewhere while the directory is swapped for a link and back", async () => {
    // The agent can rename the staging directory and put a link to another
    // folder in its place for a moment, between the proxy's checks. Another
    // process does this as fast as it can, while this one keeps reading.
    writeFileSync(join(root, "key"), "PRIVATE KEY");
    writeFileSync(join(staging.path, "key"), "copy");
    const swapper = spawn(process.execPath, ["-e", `
      const fs = require("node:fs");
      const [path, hidden, link, target, ms] = process.argv.slice(1);
      fs.symlinkSync(target, link);
      console.log("ready");
      const end = Date.now() + Number(ms);
      while (Date.now() < end) {
        fs.renameSync(path, hidden);
        fs.renameSync(link, path);
        fs.renameSync(path, link);
        fs.renameSync(hidden, path);
      }
    `, staging.path, join(root, "hidden"), join(root, "link"), root, "1500"], { stdio: ["ignore", "pipe", "inherit"] });
    const exited = once(swapper, "exit");
    await once(swapper.stdout, "data");

    const reads = new Map<string, number>();
    const end = Date.now() + 1000;
    while (Date.now() < end) {
      let outcome: string;
      try {
        outcome = readStaged("key") ?? "missing";
      } catch (_: unknown) {
        outcome = "refused";
      }
      reads.set(outcome, (reads.get(outcome) ?? 0) + 1);
    }
    const [code] = await exited;

    expect(code).toBe(0);
    expect(reads.get("PRIVATE KEY")).toBeUndefined();
    expect(reads.get("copy")).toBeGreaterThan(0);
  });

  it.runIf(posix)("refuses to read after the directory is swapped for a link to elsewhere", () => {
    writeFileSync(join(root, "key"), "PRIVATE KEY");
    rmSync(staging.path, { recursive: true });
    symlinkSync(root, staging.path);

    expect(() => readStaged("key")).toThrow("is not a directory");
  });

  it.runIf(posix)("refuses to read after the directory is replaced by another one", () => {
    renameSync(staging.path, join(root, "old"));
    mkdirSync(staging.path, { mode: 0o700 });
    writeFileSync(join(staging.path, "file"), "x");

    expect(() => readStaged("file")).toThrow("was replaced");
  });

  it.runIf(posix)("refuses to read after the directory is loosened", () => {
    writeFileSync(join(staging.path, "file"), "x");
    chmodSync(staging.path, 0o777);

    expect(() => readStaged("file")).toThrow("is writable by other users");
  });
});

describe("StagingDir.remove", () => {
  it("deletes the file that was read", () => {
    const path = join(staging.path, "report.txt");
    writeFileSync(path, "report");
    const file = staging.openFile("report.txt")!;
    closeSync(file.fd);

    staging.remove(file);

    expect(existsSync(path)).toBe(false);
  });

  it("leaves a different file alone if the name was reused", () => {
    const path = join(staging.path, "report.txt");
    writeFileSync(path, "first");
    const file = staging.openFile("report.txt")!;
    closeSync(file.fd);
    // Keep the original alive so the filesystem cannot reuse its inode number.
    renameSync(path, join(staging.path, "kept.txt"));
    writeFileSync(path, "second");

    staging.remove(file);

    expect(readFileSync(path, "utf8")).toBe("second");
  });

  it.runIf(posix)("does not delete through a directory swapped for a link to elsewhere", () => {
    writeFileSync(join(staging.path, "secret"), "copy");
    const file = staging.openFile("secret")!;
    closeSync(file.fd);
    rmSync(staging.path, { recursive: true });
    symlinkSync(root, staging.path);

    expect(() => staging.remove(file)).toThrow("is not a directory");
    expect(existsSync(secret)).toBe(true);
  });
});

describe("StagingDir.removeStale", () => {
  const later = (ms: number) => Date.now() + ms;

  it("deletes files older than 24 hours and keeps newer ones", () => {
    writeFileSync(join(staging.path, "old.txt"), "x");

    expect(staging.removeStale(STALE_FILE_AGE_MS, later(STALE_FILE_AGE_MS - 60_000))).toEqual([]);
    expect(existsSync(join(staging.path, "old.txt"))).toBe(true);

    expect(staging.removeStale(STALE_FILE_AGE_MS, later(STALE_FILE_AGE_MS + 60_000))).toEqual(["old.txt"]);
    expect(existsSync(join(staging.path, "old.txt"))).toBe(false);
  });

  it("measures age from when the file was put there, not its copied modification time", () => {
    const path = join(staging.path, "copied-with-p.txt");
    writeFileSync(path, "x");
    // `cp -p` keeps the original's access and modification times, here ten
    // days old. The change time can't be set this way: the system sets it
    // to now, when the file arrives (and again on this utimes call).
    const tenDaysAgo = new Date(Date.now() - 10 * STALE_FILE_AGE_MS);
    utimesSync(path, /* atime */ tenDaysAgo, /* mtime */ tenDaysAgo);
    const changed = statSync(path).ctimeMs;

    // Old by access and modification time, but not by change time: kept.
    expect(staging.removeStale(STALE_FILE_AGE_MS, changed + STALE_FILE_AGE_MS - 60_000)).toEqual([]);
    // Once the change time is 24 hours old: deleted.
    expect(staging.removeStale(STALE_FILE_AGE_MS, changed + STALE_FILE_AGE_MS + 60_000))
      .toEqual(["copied-with-p.txt"]);
  });

  it("never deletes its marker", () => {
    expect(staging.removeStale(STALE_FILE_AGE_MS, later(10 * STALE_FILE_AGE_MS))).toEqual([]);
    expect(existsSync(join(staging.path, MARKER_FILE))).toBe(true);
  });

  it.runIf(posix)("deletes a left-over link itself, never what it points to", () => {
    symlinkSync(secret, join(staging.path, "key"));

    expect(staging.removeStale(STALE_FILE_AGE_MS, later(2 * STALE_FILE_AGE_MS))).toEqual(["key"]);
    expect(readFileSync(secret, "utf8")).toBe("PRIVATE KEY");
  });

  it.runIf(hasProc)("deletes an old subfolder with everything in it", () => {
    mkdirSync(join(staging.path, "photos", "day1"), { recursive: true });
    writeFileSync(join(staging.path, "photos", "day1", "cat.jpg"), "x");

    expect(staging.removeStale(STALE_FILE_AGE_MS, later(STALE_FILE_AGE_MS - 60_000))).toEqual([]);
    expect(staging.removeStale(STALE_FILE_AGE_MS, later(STALE_FILE_AGE_MS + 60_000))).toEqual(["photos"]);
    expect(existsSync(join(staging.path, "photos"))).toBe(false);
  });

  // On the real clock: a `now` in the future hides an age that is read too new.
  it.runIf(hasProc)("deletes a subfolder once it is really old enough", () => {
    mkdirSync(join(staging.path, "photos", "day1"), { recursive: true });
    writeFileSync(join(staging.path, "photos", "day1", "cat.jpg"), "x");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);

    // Linux remembers the /proc/self/fd entry of a number that was used before,
    // which would hide the problem. Taking the low numbers forces a new one.
    const taken = Array.from({ length: 200 }, () => openSync(secret, "r"));
    try {
      expect(staging.removeStale(50)).toEqual(["photos"]);
    } finally {
      taken.forEach((fd) => closeSync(fd));
    }
    expect(existsSync(join(staging.path, "photos"))).toBe(false);
  });

  it.runIf(hasProc)("keeps a subfolder until the newest thing in it is old enough", () => {
    mkdirSync(join(staging.path, "photos"));
    writeFileSync(join(staging.path, "photos", "old.jpg"), "x");
    const older = statSync(join(staging.path, "photos", "old.jpg")).ctimeMs;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); // Let the clock move on.
    writeFileSync(join(staging.path, "photos", "new.jpg"), "x");
    const newer = statSync(join(staging.path, "photos", "new.jpg")).ctimeMs;
    expect(newer).toBeGreaterThan(older);

    expect(staging.removeStale(STALE_FILE_AGE_MS, older + STALE_FILE_AGE_MS + (newer - older) / 2)).toEqual([]);
    expect(existsSync(join(staging.path, "photos", "old.jpg"))).toBe(true);
    expect(staging.removeStale(STALE_FILE_AGE_MS, newer + STALE_FILE_AGE_MS)).toEqual(["photos"]);
  });

  it.runIf(hasProc)("deletes links inside a subfolder, never what they point to", () => {
    mkdirSync(join(staging.path, "photos"));
    symlinkSync(secret, join(staging.path, "photos", "key"));
    symlinkSync(root, join(staging.path, "photos", "home"));

    expect(staging.removeStale(STALE_FILE_AGE_MS, later(2 * STALE_FILE_AGE_MS))).toEqual(["photos"]);
    expect(readFileSync(secret, "utf8")).toBe("PRIVATE KEY");
    expect(existsSync(staging.path)).toBe(true);
  });

  it.runIf(posix)("deletes a top-level link to a folder, never the folder", () => {
    symlinkSync(root, join(staging.path, "home"));

    expect(staging.removeStale(STALE_FILE_AGE_MS, later(2 * STALE_FILE_AGE_MS))).toEqual(["home"]);
    expect(readFileSync(secret, "utf8")).toBe("PRIVATE KEY");
  });

  it.runIf(hasProc)("logs an entry it can't clean up and still deletes the others", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const locked = join(staging.path, "locked");
    mkdirSync(locked);
    writeFileSync(join(locked, "cat.jpg"), "x");
    writeFileSync(join(staging.path, "a.txt"), "x");
    writeFileSync(join(staging.path, "z.txt"), "x");
    chmodSync(locked, 0o400); // Its files can be listed, but not checked.

    try {
      expect(staging.removeStale(STALE_FILE_AGE_MS, later(2 * STALE_FILE_AGE_MS)).sort()).toEqual(["a.txt", "z.txt"]);
      expect(log).toHaveBeenCalledWith(`Could not clean up "locked" in ${staging.path}:`, expect.any(Error));
    } finally {
      chmodSync(locked, 0o700);
      log.mockRestore();
    }
    expect(existsSync(join(locked, "cat.jpg"))).toBe(true);
  });

  it.skipIf(hasProc)("leaves subfolders alone where /proc is missing", () => {
    mkdirSync(join(staging.path, "photos"));
    writeFileSync(join(staging.path, "photos", "cat.jpg"), "x");

    expect(staging.removeStale(STALE_FILE_AGE_MS, later(2 * STALE_FILE_AGE_MS))).toEqual([]);
    expect(existsSync(join(staging.path, "photos", "cat.jpg"))).toBe(true);
  });

  it("leaves a subfolder nested too deeply to check safely", () => {
    const deep = join(staging.path, ...Array.from({ length: 40 }, (_, i) => `d${i}`));
    mkdirSync(deep, { recursive: true });

    expect(staging.removeStale(STALE_FILE_AGE_MS, later(2 * STALE_FILE_AGE_MS))).toEqual([]);
    expect(existsSync(deep)).toBe(true);
  });

  it.runIf(posix)("deletes nothing after the directory is swapped for a link to elsewhere", () => {
    rmSync(staging.path, { recursive: true });
    symlinkSync(root, staging.path);

    expect(() => staging.removeStale(STALE_FILE_AGE_MS, later(2 * STALE_FILE_AGE_MS)))
      .toThrow("is not a directory");
    expect(existsSync(secret)).toBe(true);
  });
});

describe("scheduleStaleCleanup", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("cleans up straight away and then every hour", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    writeFileSync(join(staging.path, "first.txt"), "x");

    vi.setSystemTime(Date.now() + STALE_FILE_AGE_MS + 60_000);
    const timer = scheduleStaleCleanup(staging);
    expect(existsSync(join(staging.path, "first.txt"))).toBe(false);

    writeFileSync(join(staging.path, "second.txt"), "x");
    vi.setSystemTime(Date.now() + STALE_FILE_AGE_MS + 60_000);
    vi.advanceTimersByTime(60 * 60 * 1000);
    expect(existsSync(join(staging.path, "second.txt"))).toBe(false);

    clearInterval(timer);
  });

  it.runIf(posix)("logs a problem instead of throwing, so the proxy keeps running", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    rmSync(staging.path, { recursive: true });
    symlinkSync(root, staging.path);

    const timer = scheduleStaleCleanup(staging);
    clearInterval(timer);

    expect(log).toHaveBeenCalledWith(`Could not clean up ${staging.path}:`, expect.any(Error));
    expect(existsSync(secret)).toBe(true);
  });
});
