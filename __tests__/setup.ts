import { afterEach } from "vitest";

// StagingDir.open makes the staging directory the working directory. Put it
// back after each test, so one test's (deleted) folder is not the next one's.
const startDir = process.cwd();

afterEach(() => {
  process.chdir(startDir);
});
