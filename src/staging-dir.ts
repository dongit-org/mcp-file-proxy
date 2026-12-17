import {
  constants, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readlinkSync,
  realpathSync, rmdirSync, unlinkSync,
} from "node:fs";
import type { Stats } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";

/**
 * The default staging directory: a per-user folder in the system temp
 * directory. The user ID keeps users on a shared machine (where `/tmp` is
 * shared) from colliding or planting files in each other's folder.
 * @returns The absolute path of the default staging directory.
 */
export function defaultStagingDir(): string {
  const uid = process.getuid?.();
  return join(tmpdir(), uid === undefined ? "mcp-file-proxy-files" : `mcp-file-proxy-files-${uid}`);
}

/**
 * The default largest file the proxy uploads: 250000 kilobytes. Set
 * `MCP_FILE_MAX_KB` to change it.
 */
export const DEFAULT_MAX_FILE_BYTES = 250_000 * 1024;

/**
 * How long a file may stay in the staging directory before it is treated as
 * left over (by a failed or interrupted upload, or one never made) and
 * deleted: 24 hours.
 */
export const STALE_FILE_AGE_MS = 24 * 60 * 60 * 1000;

/** How often the proxy looks for left-over files: every hour. */
export const STALE_CHECK_INTERVAL_MS = 60 * 60 * 1000;

/** A file in the staging directory, opened for reading. */
export interface StagedFile {
  /** The file name inside the staging directory. */
  name: string;
  /** A read-only file descriptor for the file. The caller must close it. */
  fd: number;
  /** The file's size in bytes when it was opened. Only this much is read. */
  size: number;
  /** The file's device and inode, used to confirm it before deleting it. */
  dev: number;
  ino: number;
}

/**
 * The only directory the proxy reads files from.
 *
 * The proxy never reads a path the agent names directly. Instead the agent
 * copies the file into this directory with its own tools, so whatever the
 * agent's host enforces (sandbox, permission rules, prompts) applies to that
 * copy. The proxy then reads the file from here and deletes it after upload.
 * Files and subfolders left behind are deleted after 24 hours.
 *
 * Because creating a link needs no read access to its target, the directory
 * must not let a link stand in for a copy: names are bare file names,
 * symbolic links are refused, hard links are refused, and the directory
 * itself must be a real directory that only its owner can write to.
 */
export class StagingDir {
  readonly path: string;
  private readonly dev: number;
  private readonly ino: number;
  /** The largest file, in bytes, that {@link openFile} accepts. */
  readonly maxFileBytes: number;

  private constructor(path: string, stats: Stats, maxFileBytes: number) {
    this.path = path;
    this.maxFileBytes = maxFileBytes;
    this.dev = stats.dev;
    this.ino = stats.ino;
  }

  /**
   * Creates the directory (mode 0700) if it does not exist, and checks it
   * is safe to use.
   * @param path - The directory to use. Resolved against the working directory.
   * @param maxFileBytes - The largest file, in bytes, to accept.
   * @returns The staging directory.
   * @throws If the path is not a real directory owned by the current user,
   *   or if other users can write to it.
   */
  static open(path: string, maxFileBytes: number = DEFAULT_MAX_FILE_BYTES): StagingDir {
    // Resolve symlinks in the parents (such as macOS's /tmp -> /private/tmp)
    // once, so later checks can compare against the real path.
    const absolute = resolve(path);
    mkdirSync(absolute, { recursive: true, mode: 0o700 });
    const real = join(realpathSync(dirname(absolute)), basename(absolute));
    return new StagingDir(real, checkDirectory(real), maxFileBytes);
  }

  /**
   * Resolves an agent-supplied value to a file name in this directory.
   * Accepts a bare file name, or an absolute path whose parent is this
   * directory.
   * @param value - The value the agent supplied.
   * @returns The file name, or `undefined` if the value names no file here.
   */
  resolveName(value: string): string | undefined {
    if (isAbsolute(value)) {
      return dirname(resolve(value)) === this.path ? basename(value) : undefined;
    }

    if (value === "." || value === ".." || /[/\\\0]/.test(value)) {
      return undefined;
    }

    return value;
  }

  /**
   * Opens a staged file for reading, refusing anything that is not a plain
   * copy inside this directory.
   * @param name - A file name from {@link resolveName}.
   * @returns The opened file, or `undefined` if no such file exists.
   * @throws If the file or the directory fails a safety check.
   */
  openFile(name: string): StagedFile | undefined {
    this.checkUnchanged();
    const filePath = join(this.path, name);

    let before: Stats | undefined;
    try {
      before = lstatSync(filePath, { throwIfNoEntry: false });
    } catch (error: unknown) {
      // A long base64 value is not a file name, so it is not a staged file.
      if ((error as NodeJS.ErrnoException).code === "ENAMETOOLONG") {
        return undefined;
      }
      throw error;
    }
    if (!before) {
      return undefined;
    }
    if (before.isSymbolicLink()) {
      throw new Error(`"${name}" is a symbolic link. Copy the file itself into ${this.path}`);
    }

    // O_NOFOLLOW refuses a symlink swapped in after the check above. It does
    // not exist on Windows, where the checks on the opened file below apply.
    const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const stats = fstatSync(fd);
      if (!stats.isFile()) {
        throw new Error(`"${name}" in ${this.path} is not a regular file`);
      }
      if (stats.nlink !== 1) {
        throw new Error(`"${name}" is a hard link. Copy the file itself into ${this.path}`);
      }
      if (stats.size > this.maxFileBytes) {
        throw new Error(`"${name}" is ${formatSize(stats.size)}, larger than the `
          + `${formatSize(this.maxFileBytes)} upload limit`);
      }
      if (stats.dev !== before.dev || stats.ino !== before.ino) {
        throw new Error(`"${name}" in ${this.path} changed while it was being opened`);
      }
      this.checkOpenedPath(fd, filePath);
      this.checkUnchanged();
      return { name, fd, size: stats.size, dev: stats.dev, ino: stats.ino };
    } catch (error: unknown) {
      closeSync(fd);
      throw error;
    }
  }

  /**
   * Deletes a staged file, but only if the name still refers to the file
   * that was read. That keeps a swapped directory or file from turning the
   * delete onto some other file.
   * @param file - The file returned by {@link openFile}.
   */
  remove(file: StagedFile): void {
    this.inPinnedDirectory((dir) => {
      const filePath = join(dir, file.name);
      const stats = lstatSync(filePath, { throwIfNoEntry: false });
      if (stats?.isFile() && stats.dev === file.dev && stats.ino === file.ino) {
        unlinkSync(filePath);
      }
    });
  }

  /**
   * Deletes files and subfolders that have been in the directory for longer
   * than `maxAgeMs`, left over by failed or interrupted uploads, or never
   * uploaded. Subfolders can't be uploaded from, so one is deleted once it
   * and everything in it is old enough. Age is measured from the change
   * time, which is set when something is put here and cannot be backdated
   * (unlike the modification time, which `cp -p` copies). A link is deleted
   * itself, never what it points to.
   * @param maxAgeMs - How old an entry must be to be deleted.
   * @param now - The current time, in milliseconds since the epoch.
   * @returns The names of the deleted top-level files and subfolders.
   */
  removeStale(maxAgeMs: number = STALE_FILE_AGE_MS, now: number = Date.now()): string[] {
    return this.inPinnedDirectory((dir) => {
      const removed: string[] = [];
      for (const name of readdirSync(dir)) {
        const entry = join(dir, name);
        const stats = lstatSync(entry, { throwIfNoEntry: false });
        if (!stats) {
          continue;
        }

        if (stats.isDirectory()) {
          const newest = inOpenedSubfolder(dir, name, 1, newestChange);
          if (newest !== undefined && now - newest >= maxAgeMs) {
            inOpenedSubfolder(dir, name, 1, removeContents);
            rmdirSync(entry);
            removed.push(name);
          }
        } else if (now - stats.ctimeMs >= maxAgeMs) {
          unlinkSync(entry);
          removed.push(name);
        }
      }
      return removed;
    });
  }

  /**
   * Returns true if `value` names something that exists inside a subfolder
   * of this directory, which can't be uploaded from, so the agent can be
   * told to put the file directly in this directory instead.
   * @param value - The value the agent supplied.
   */
  isInSubfolder(value: string): boolean {
    const target = resolve(this.path, value);
    const inside = relative(this.path, target);
    if (inside === "" || inside.startsWith("..") || isAbsolute(inside) || !/[/\\]/.test(inside)) {
      return false;
    }
    try {
      return lstatSync(target, { throwIfNoEntry: false }) !== undefined;
    } catch (_: unknown) {
      return false; // Such as a long base64 value that is not a path at all.
    }
  }

  /**
   * Runs `action` with a path to this directory that a swap cannot redirect,
   * so a delete never lands in some other directory.
   *
   * On Linux the directory is opened once and reached through
   * /proc/self/fd, which keeps pointing at the opened directory even if its
   * path is swapped for a link to somewhere else. Elsewhere the directory is
   * checked first and reached by its path.
   */
  private inPinnedDirectory<T>(action: (dir: string) => T): T {
    this.checkUnchanged();
    if (!existsSync("/proc/self/fd")) {
      return action(this.path);
    }

    const fd = openSync(this.path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const stats = fstatSync(fd);
      if (stats.dev !== this.dev || stats.ino !== this.ino) {
        throw new Error(`Staging directory ${this.path} was replaced`);
      }
      return action(`/proc/self/fd/${fd}`);
    } finally {
      closeSync(fd);
    }
  }

  /** Throws if the directory was replaced or loosened since it was opened. */
  private checkUnchanged(): void {
    const stats = checkDirectory(this.path);
    if (stats.dev !== this.dev || stats.ino !== this.ino) {
      throw new Error(`Staging directory ${this.path} was replaced`);
    }
  }

  /**
   * On Linux, confirms through /proc which file the descriptor actually
   * refers to. This catches the parent directory being swapped for a link
   * and back again around the open, which O_NOFOLLOW alone does not.
   */
  private checkOpenedPath(fd: number, expected: string): void {
    let actual: string;
    try {
      actual = readlinkSync(`/proc/self/fd/${fd}`);
    } catch (_: unknown) {
      return; // No /proc on this platform: rely on the other checks.
    }
    if (actual !== expected) {
      throw new Error(`"${basename(expected)}" does not resolve to a file inside ${this.path}`);
    }
  }
}

/**
 * Deletes left-over files from the staging directory now, then every hour.
 * Problems are logged, never thrown, so cleanup cannot stop the proxy. The
 * timer does not keep the process alive.
 * @param staging - The staging directory to clean.
 * @returns The timer, which can be passed to `clearInterval`.
 */
export function scheduleStaleCleanup(staging: StagingDir): NodeJS.Timeout {
  const clean = (): void => {
    try {
      const removed = staging.removeStale();
      if (removed.length > 0) {
        console.error(`Deleted ${removed.length} left-over file(s) older than 24 hours from ${staging.path}`);
      }
    } catch (error: unknown) {
      console.error(`Could not clean up ${staging.path}:`, error);
    }
  };

  clean();
  return setInterval(clean, STALE_CHECK_INTERVAL_MS).unref();
}

/**
 * How deep the cleanup goes into nested subfolders. Anything deeper is left
 * alone, so a deliberately deep tree cannot use up file handles or the stack.
 */
const MAX_CLEANUP_DEPTH = 32;

/**
 * Runs `action` on a subfolder of `parent`, with a path a swap cannot
 * redirect. On Linux the subfolder is opened without following links and
 * reached through /proc/self/fd, so if it is swapped for a link the open
 * fails instead of following it. Elsewhere it is checked to be a real
 * directory first and reached by its path.
 * @returns What `action` returns, or `undefined` if the subfolder is gone,
 *   is not a real directory, or is nested too deeply.
 */
function inOpenedSubfolder<T>(
  parent: string,
  name: string,
  depth: number,
  action: (dir: string, depth: number) => T,
): T | undefined {
  if (depth > MAX_CLEANUP_DEPTH) {
    return undefined;
  }
  const path = join(parent, name);

  if (!existsSync("/proc/self/fd")) {
    return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ? action(path, depth) : undefined;
  }

  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch (_: unknown) {
    return undefined; // Gone, or replaced by a link or a file.
  }
  try {
    return action(`/proc/self/fd/${fd}`, depth);
  } finally {
    closeSync(fd);
  }
}

/**
 * Returns the most recent change time of a folder and everything in it, or
 * `undefined` if part of it could not be checked (so it is never treated as
 * old). Links are not followed.
 */
function newestChange(dir: string, depth: number): number | undefined {
  let newest = lstatSync(dir).ctimeMs;
  for (const name of readdirSync(dir)) {
    const stats = lstatSync(join(dir, name), { throwIfNoEntry: false });
    if (!stats) {
      continue;
    }
    const changed = stats.isDirectory() ? inOpenedSubfolder(dir, name, depth + 1, newestChange) : stats.ctimeMs;
    if (changed === undefined) {
      return undefined;
    }
    newest = Math.max(newest, changed);
  }
  return newest;
}

/** Deletes everything in a folder, without following links. */
function removeContents(dir: string, depth: number): void {
  for (const name of readdirSync(dir)) {
    const entry = join(dir, name);
    const stats = lstatSync(entry, { throwIfNoEntry: false });
    if (stats?.isDirectory()) {
      inOpenedSubfolder(dir, name, depth + 1, removeContents);
      rmdirSync(entry);
    } else if (stats) {
      unlinkSync(entry);
    }
  }
}

/** Formats a byte count for messages, in units of 1024. */
function formatSize(bytes: number): string {
  const kb = bytes / 1024;
  return kb < 1024 ? `${kb.toFixed(1)} KB` : `${(kb / 1024).toFixed(1)} MB`;
}

/**
 * Checks that a path is a real directory, owned by the current user and not
 * writable by anyone else.
 * @returns The directory's stats.
 */
function checkDirectory(path: string): Stats {
  const stats = lstatSync(path, { throwIfNoEntry: false });
  if (!stats?.isDirectory()) {
    throw new Error(`Staging directory ${path} is not a directory (a symbolic link is not accepted)`);
  }

  const uid = process.getuid?.();
  if (uid !== undefined) {
    if (stats.uid !== uid) {
      throw new Error(`Staging directory ${path} is not owned by the current user`);
    }
    if ((stats.mode & 0o022) !== 0) {
      throw new Error(`Staging directory ${path} is writable by other users. Run: chmod 700 ${path}`);
    }
  }

  return stats;
}
