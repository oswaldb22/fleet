/** Inner seam: the process runner's deadline and stderr watcher. */
import { expect, test } from "bun:test";
import { FleetError } from "../src/errors";
import { createProcessRunner } from "../src/process/runner";

const runner = createProcessRunner({ PATH: "/usr/bin:/bin" });

test("a child that outlives its deadline fails with timeout and names the phase", async () => {
  const started = Date.now();
  const error = await runner
    .run("sleep", ["30"], { deadlineMs: 200, phase: "ssh login" })
    .catch((e) => e);
  expect(error).toBeInstanceOf(FleetError);
  expect(error.code).toBe("timeout");
  expect(error.exitCode).toBe(6);
  expect(error.message).toContain("ssh login");
  expect(Date.now() - started).toBeLessThan(5_000);
});

test("a stderr watcher can stop the child", async () => {
  const result = await runner.run("sh", ["-c", "echo 'visit: https://x' >&2; sleep 30"], {
    onStderrLine: (line) => (line.includes("visit:") ? "kill" : undefined),
  });
  expect(result.killedByWatcher).toBe(true);
  expect(result.stderr).toContain("https://x");
});

test("capture is bounded and flags truncation", async () => {
  const result = await runner.run("sh", ["-c", "printf 0123456789"], { captureLimit: 4 });
  expect(result.stdout).toBe("0123");
  expect(result.stdoutTruncated).toBe(true);
});

test("a missing program fails with tool_missing", async () => {
  const error = await runner.run("no-such-program-xyz", []).catch((e) => e);
  expect(error.code).toBe("tool_missing");
});
