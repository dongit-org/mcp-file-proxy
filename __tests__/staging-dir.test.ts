import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  chmodSync, closeSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync,
  renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DEFAULT_MAX_FILE_BYTES, StagingDir, defaultStagingDir } from "../src/staging-dir.js";

const posix = process.platform !== "win32";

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

  it.runIf(posix)("refuses a staging directory that others can write to", () => {
    const shared = join(root, "shared");
    mkdirSync(shared);
    chmodSync(shared, 0o777);

    expect(() => StagingDir.open(shared)).toThrow("is writable by other users");
  });
});

describe("StagingDir.resolveName", () => {
  it("accepts a bare file name", () => {
    expect(staging.resolveName("report.pdf")).toBe("report.pdf");
  });

  it("accepts an absolute path directly inside the directory", () => {
    expect(staging.resolveName(join(staging.path, "report.pdf"))).toBe("report.pdf");
  });

  it.each(["../secret", "sub/file", "sub\\file", ".", "..", "a\0b"])("refuses %j", (value) => {
    expect(staging.resolveName(value)).toBeUndefined();
  });

  it("refuses absolute paths elsewhere, including ones that climb back out", () => {
    expect(staging.resolveName(secret)).toBeUndefined();
    expect(staging.resolveName(join(staging.path, "..", "secret"))).toBeUndefined();
    expect(staging.resolveName(join(staging.path, "sub", "file"))).toBeUndefined();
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
