import { spawn } from "node:child_process";
import { open, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";

type State = {
  id: string;
  pid: number;
  status: "running" | "completed" | "failed";
  startedAt: string;
  finishedAt?: string;
  exitCode?: number;
  logPath: string;
};

const [id, logPath, statePath, repositoryPath] = process.argv.slice(2);
if (!id || !logPath || !statePath || !repositoryPath || !/^[0-9a-f-]{36}$/.test(id)) process.exit(64);
const cvVerifyPath = resolve(homedir(), "bin", "cv-verify");
const startedAt = new Date().toISOString();

async function saveState(state: State): Promise<void> {
  const temporary = statePath + "." + randomUUID() + ".tmp";
  await writeFile(temporary, JSON.stringify(state, null, 2), { mode: 0o600 });
  await rename(temporary, statePath);
}

const log = await open(logPath, "a", 0o600);
try {
  await log.writeFile("CV_VERIFY_RUN=" + id + "\\nSTARTED=" + startedAt + "\\n");
  const child = spawn(cvVerifyPath, [], {
    cwd: repositoryPath,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"]
  });
  const running: State = { id, pid: process.pid, status: "running", startedAt, logPath };
  await saveState(running);
  const append = async (chunk: Buffer): Promise<void> => { await log.write(chunk); };
  child.stdout.on("data", chunk => { void append(chunk); });
  child.stderr.on("data", chunk => { void append(chunk); });

  let timeoutHandle: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<number>(resolveTimeout => {
    timeoutHandle = setTimeout(() => {
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
      resolveTimeout(124);
    }, 60 * 60_000);
  });
  const exitPromise = new Promise<number>(resolveExit => {
    child.once("error", async error => {
      await log.writeFile("\\n[cv-verify spawn error] " + error.message + "\\n");
      resolveExit(127);
    });
    child.once("close", (code, signal) => resolveExit(signal ? 128 : (code ?? 1)));
  });
  const exitCode = await Promise.race([exitPromise, timeoutPromise]);
  if (timeoutHandle) clearTimeout(timeoutHandle);
  const finishedAt = new Date().toISOString();
  await log.writeFile("\\nEXIT_CODE=" + exitCode + "\\nFINISHED=" + finishedAt + "\\n");
  await saveState({ ...running, status: exitCode === 0 ? "completed" : "failed", finishedAt, exitCode });
} finally {
  await log.close();
}