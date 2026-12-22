import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { MARKER_FILE, StagingDir } from "../src/staging-dir.js";

// What another process does just before or after the proxy lists the directory.
const other = vi.hoisted(() => ({
  beforeList: undefined as (() => void) | undefined,
  afterList: undefined as (() => void) | undefined,
}));

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    readdirSync: (path: string) => {
      other.beforeList?.();
      const entries = fs.readdirSync(path);
      other.afterList?.();
      return entries;
    },
  };
});

const startDir = process.cwd();
let root: string;
let path: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mcp-file-proxy-race-"));
  path = join(root, "staging");
});

afterEach(() => {
  other.beforeList = undefined;
  other.afterList = undefined;
  process.chdir(startDir);
  rmSync(root, { recursive: true, force: true });
});

describe("StagingDir.open while another proxy starts in the same directory", () => {
  const mark = () => writeFileSync(join(path, MARKER_FILE), "");

  it("accepts a marker that appears before the directory is listed", () => {
    other.beforeList = mark;

    expect(StagingDir.open(path).resolveName("a.txt")).toBe("a.txt");
  });

  it("accepts a marker that appears after the directory is listed", () => {
    other.afterList = mark;

    expect(StagingDir.open(path).resolveName("a.txt")).toBe("a.txt");
  });

  it("still refuses other files that appear, and does not mark the directory", () => {
    other.beforeList = () => writeFileSync(join(path, "mine.txt"), "x");

    expect(() => StagingDir.open(path)).toThrow("is not empty (mine.txt)");
    expect(existsSync(join(path, MARKER_FILE))).toBe(false);
  });

  it.runIf(process.platform !== "win32")("still refuses a link that appears in place of the marker", () => {
    other.afterList = () => symlinkSync(join(root, "elsewhere"), join(path, MARKER_FILE));

    expect(() => StagingDir.open(path)).toThrow("is not a regular file");
    expect(existsSync(join(root, "elsewhere"))).toBe(false);
  });
});
