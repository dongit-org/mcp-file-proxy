import {
  constants, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync,
  rmdirSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import type { Stats } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";

/**
 * The file that marks a folder as a staging directory. The proxy deletes
 * whatever is left in its staging directory, so it only uses a folder that
 * was empty when it started using it, and marks it with this file.
 */
export const MARKER_FILE = ".mcp-file-proxy-staging";

const MARKER_TEXT = "This folder is the staging directory of mcp-file-proxy. The proxy uploads files from\n"
  + "here and deletes them afterwards; anything left behind is deleted after 24 hours.\n"
  + "Do not keep anything else in this folder.\n";

/** The folder the proxy was started in, before it moves into the staging directory. */
const START_DIR = process.cwd();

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
 *
 * The directory's path cannot be trusted between one check and the next: the
 * agent can rename the directory and put a link to some other folder in its
 * place for a moment. So {@link StagingDir.open} makes the directory the
 * process's working directory, and files are opened by bare name relative to
 * it. The working directory refers to the directory itself, not its path, so
 * a swapped path cannot redirect a read or a delete. (Node has no `openat`;
 * this gives the same guarantee on every platform.)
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
   * Creates the directory (mode 0700) if it does not exist, checks it is safe
   * to use, and makes it the process's working directory.
   *
   * Because the proxy deletes what is left in the directory, it must be a
   * folder used only by the proxy. It is accepted if it is empty, in which
   * case it is marked with {@link MARKER_FILE}, or if it already has that
   * marker (from an earlier start). The home folder, the folder
   * the proxy was started in, and any folder that contains either are always
   * refused, marker or not.
   *
   * Changing the working directory affects the whole process: resolve any
   * relative path that is used later before calling this, and do not change
   * the working directory afterwards. Only the most recently opened staging
   * directory can be used; an earlier one refuses to read or delete.
   * @param path - The directory to use. Resolved against the working directory.
   * @param maxFileBytes - The largest file, in bytes, to accept.
   * @returns The staging directory.
   * @throws If the path is not a real directory owned by the current user,
   *   if other users can write to it, or if it is not used only by the proxy.
   */
  static open(path: string, maxFileBytes: number = DEFAULT_MAX_FILE_BYTES): StagingDir {
    // Resolve symlinks in the parents (such as macOS's /tmp -> /private/tmp)
    // once, so later checks can compare against the real path.
    const absolute = resolve(path);
    mkdirSync(absolute, { recursive: true, mode: 0o700 });
    const real = join(realpathSync(dirname(absolute)), basename(absolute));
    const checked = checkDirectory(real);
    refuseProtected(real);
    process.chdir(real);

    // chdir follows the path, so confirm it landed in the directory checked.
    const landed = checkDirectory(".", real);
    if (landed.dev !== checked.dev || landed.ino !== checked.ino) {
      throw new Error(`Staging directory ${real} changed while it was being opened`);
    }
    claimDirectory(real);
    return new StagingDir(real, landed, maxFileBytes);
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
      const full = resolve(value);
      return dirname(full) === this.path ? this.resolveName(basename(full)) : undefined;
    }

    if (value === "." || value === ".." || value === MARKER_FILE || /[/\\\0]/.test(value)) {
      return undefined;
    }

    // "D:file" is relative to another drive, and "file:stream" is an NTFS
    // stream. No Windows file name contains a colon.
    if (process.platform === "win32" && value.includes(":")) {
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

    // By bare name, so it is looked up in the working directory: the
    // staging directory itself, whatever its path now leads to.
    let before: Stats | undefined;
    try {
      before = lstatSync(name, { throwIfNoEntry: false });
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
    // Checked before opening: opening a named pipe would wait for a writer
    // and block the whole proxy.
    if (!before.isFile()) {
      throw new Error(`"${name}" in ${this.path} is not a regular file`);
    }

    // O_NOFOLLOW refuses a symlink swapped in after the check above, and
    // O_NONBLOCK keeps a pipe swapped in from blocking the open. Neither
    // exists on Windows, where the checks on the opened file below apply.
    const fd = openSync(name, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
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
    this.checkUnchanged();
    const stats = lstatSync(file.name, { throwIfNoEntry: false });
    if (stats?.isFile() && stats.dev === file.dev && stats.ino === file.ino) {
      unlinkSync(file.name);
    }
  }

  /**
   * Deletes files and subfolders that have been in the directory for longer
   * than `maxAgeMs`, left over by failed or interrupted uploads, or never
   * uploaded. Subfolders can't be uploaded from, so one is deleted once it
   * and everything in it is old enough. Age is measured from the change
   * time, which is set when something is put here and cannot be backdated
   * (unlike the modification time, which `cp -p` copies). A link is deleted
   * itself, never what it points to.
   *
   * Subfolders are only deleted on Linux, where each one can be opened and
   * then reached through /proc/self/fd so a swap cannot redirect the delete.
   * Elsewhere they are left alone.
   *
   * An entry that can't be checked or deleted is logged and skipped, so it
   * does not keep the others from being deleted.
   * @param maxAgeMs - How old an entry must be to be deleted.
   * @param now - The current time, in milliseconds since the epoch.
   * @returns The names of the deleted top-level files and subfolders.
   */
  removeStale(maxAgeMs: number = STALE_FILE_AGE_MS, now: number = Date.now()): string[] {
    this.checkUnchanged();
    // Bare names throughout: they are looked up in the working directory.
    const removed: string[] = [];
    for (const name of readdirSync(".")) {
      try {
        const stats = name === MARKER_FILE ? undefined : lstatSync(name, { throwIfNoEntry: false });
        if (!stats) {
          continue;
        }

        if (stats.isDirectory()) {
          const newest = inOpenedSubfolder(".", name, 1, newestChange);
          if (newest !== undefined && now - newest >= maxAgeMs) {
            inOpenedSubfolder(".", name, 1, removeContents);
            rmdirSync(name);
            removed.push(name);
          }
        } else if (now - stats.ctimeMs >= maxAgeMs) {
          unlinkSync(name);
          removed.push(name);
        }
      } catch (error: unknown) {
        console.error(`Could not clean up "${name}" in ${this.path}:`, error);
      }
    }
    return removed;
  }

  /**
   * Returns true if `value` is a path inside a subfolder of this directory,
   * which can't be uploaded from, so the agent can be told to put the file
   * directly in this directory instead.
   * @param value - The value the agent supplied.
   */
  isInSubfolder(value: string): boolean {
    const target = resolve(this.path, value);
    const inside = relative(this.path, target);
    return !inside.startsWith("..") && !isAbsolute(inside) && /[/\\]/.test(inside);
  }

  /**
   * Throws if the working directory is no longer this staging directory, or
   * was loosened, or if the staging path no longer leads to it.
   *
   * Reads and deletes go through the working directory, so only the first
   * check keeps them in the right place. The second makes a replaced
   * directory fail with a clear error, instead of the agent's copies landing
   * somewhere the proxy never looks.
   */
  private checkUnchanged(): void {
    const here = checkDirectory(".", this.path);
    if (here.dev !== this.dev || here.ino !== this.ino) {
      throw new Error(`The working directory is no longer the staging directory ${this.path}`);
    }
    const there = checkDirectory(this.path);
    if (there.dev !== this.dev || there.ino !== this.ino) {
      throw new Error(`Staging directory ${this.path} was replaced`);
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
 * redirect. The subfolder is opened without following links and reached
 * through /proc/self/fd, so if it is swapped for a link the open fails
 * instead of following it. Without /proc (macOS, Windows) there is no such
 * path, so the subfolder is not touched.
 * @returns What `action` returns, or `undefined` if the subfolder is gone,
 *   is not a real directory, is nested too deeply, or there is no /proc.
 */
function inOpenedSubfolder<T>(
  parent: string,
  name: string,
  depth: number,
  action: (dir: string, depth: number) => T,
): T | undefined {
  if (depth > MAX_CLEANUP_DEPTH || !existsSync("/proc/self/fd")) {
    return undefined;
  }
  const path = join(parent, name);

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
  let newest = statSync(dir).ctimeMs;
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
 * Refuses a staging directory that is, or contains, the home folder or the
 * folder the proxy was started in (usually the agent's project). Those hold
 * the user's own files, which the proxy would upload without a copy and
 * delete after 24 hours.
 * @param real - The staging directory's real path.
 */
function refuseProtected(real: string): void {
  for (const [what, dir] of [["home folder", homedir()], ["folder the proxy was started in", START_DIR]]) {
    let protectedDir: string;
    try {
      protectedDir = realpathSync(dir);
    } catch (_: unknown) {
      continue; // Gone, so there is nothing in it to protect.
    }
    const inside = relative(real, protectedDir);
    if (inside === "" || (!inside.startsWith("..") && !isAbsolute(inside))) {
      throw new Error(`Staging directory ${real} is or contains the ${what} (${protectedDir}). `
        + "The proxy deletes what is left in its staging directory: set MCP_FILE_DIR to a folder used only by it");
    }
  }
}

/**
 * Makes sure the working directory (the staging directory) is used only by
 * the proxy: marks it if it is empty, accepts it if the proxy marked it on
 * an earlier start, and refuses it otherwise. Another proxy may be starting
 * in the same directory, so the marker is looked for again if it could have
 * appeared since the last look.
 * @param real - The staging directory's real path, for messages.
 */
function claimDirectory(real: string): void {
  if (hasMarker(real)) {
    return;
  }

  const entries = readdirSync(".");
  if (entries.length > 0) {
    if (hasMarker(real)) {
      return;
    }
    const shown = entries.slice(0, 3).join(", ") + (entries.length > 3 ? ", ..." : "");
    throw new Error(`Staging directory ${real} is not empty (${shown}). The proxy deletes what is left in its `
      + "staging directory, so it only uses a new, empty folder: set MCP_FILE_DIR to one");
  }

  try {
    // Exclusive, so an existing file or link is never written through.
    writeFileSync(MARKER_FILE, MARKER_TEXT, { flag: "wx", mode: 0o600 });
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !hasMarker(real)) {
      throw error;
    }
  }
}

/**
 * Returns true if the working directory has the proxy's marker.
 * @param real - The staging directory's real path, for messages.
 * @throws If the marker is not a regular file.
 */
function hasMarker(real: string): boolean {
  const marker = lstatSync(MARKER_FILE, { throwIfNoEntry: false });
  if (marker && !marker.isFile()) {
    throw new Error(`${MARKER_FILE} in staging directory ${real} is not a regular file`);
  }
  return marker !== undefined;
}

/**
 * Checks that a path is a real directory, owned by the current user and not
 * writable by anyone else.
 * @param path - The directory to check.
 * @param label - How to name it in errors. Defaults to `path`.
 * @returns The directory's stats.
 */
function checkDirectory(path: string, label: string = path): Stats {
  const stats = lstatSync(path, { throwIfNoEntry: false });
  if (!stats?.isDirectory()) {
    throw new Error(`Staging directory ${label} is not a directory (a symbolic link is not accepted)`);
  }

  const uid = process.getuid?.();
  if (uid !== undefined) {
    if (stats.uid !== uid) {
      throw new Error(`Staging directory ${label} is not owned by the current user`);
    }
    if ((stats.mode & 0o022) !== 0) {
      throw new Error(`Staging directory ${label} is writable by other users. Run: chmod 700 ${label}`);
    }
  }

  return stats;
}
