import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

type VerifyState = {
  id: string;
  pid: number;
  status: "running" | "completed" | "failed";
  startedAt: string;
  finishedAt?: string;
  exitCode?: number;
  logPath: string;
};

const stateDir = resolve(homedir(), ".cache", "chatgpt-mac-terminal-mcp", "cv-verify");
const activePath = resolve(stateDir, "active.json");
const workerPath = resolve(dirname(fileURLToPath(import.meta.url)), "cvVerifyWorker.js");
const MAX_LOG_OUTPUT = 140_000;

async function ensureStateDir(): Promise<void> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
}

async function readState(): Promise<VerifyState | null> {
  try {
    return JSON.parse(await readFile(activePath, "utf8")) as VerifyState;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function writeState(state: VerifyState): Promise<void> {
  const temporary = activePath + "." + randomUUID() + ".tmp";
  await writeFile(temporary, JSON.stringify(state, null, 2), { mode: 0o600 });
  await rename(temporary, activePath);
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function startCvVerify(repositoryPath: string): Promise<string> {
  await ensureStateDir();
  const lockPath = resolve(stateDir, "start.lock");
  let lock;
  try {
    lock = await open(lockPath, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error("A cv-verify start is already being processed. Check status before retrying.");
    }
    throw error;
  }

  try {
    const previous = await readState();
    if (previous?.status === "running" && isProcessAlive(previous.pid)) {
      throw new Error("cv-verify is already running (run " + previous.id + "). Use get_cv_verify_status instead of starting another run.");
    }

    const id = randomUUID();
    const logPath = resolve(stateDir, id + ".log");
    const initial: VerifyState = {
      id,
      pid: 0,
      status: "running",
      startedAt: new Date().toISOString(),
      logPath
    };
    await writeState(initial);

    const child = spawn(process.execPath, [workerPath, id, logPath, activePath, repositoryPath], {
      cwd: repositoryPath,
      detached: true,
      stdio: "ignore",
      env: process.env
    });
    child.once("error", async error => {
      const failed = { ...initial, status: "failed" as const, finishedAt: new Date().toISOString(), exitCode: 127 };
      await writeState(failed).catch(() => undefined);
      await writeFile(logPath, "Unable to launch cv-verify worker: " + error.message + "\\n", { mode: 0o600 }).catch(() => undefined);
    });
    child.unref();
    if (!child.pid) throw new Error("Could not start the cv-verify worker.");
    await writeState({ ...initial, pid: child.pid });
    return JSON.stringify({
      started: true,
      runId: id,
      status: "running",
      pid: child.pid,
      startedAt: initial.startedAt,
      note: "Verification continues independently. Poll get_cv_verify_status, then retrieve the log with get_cv_verify_result."
    }, null, 2);
  } finally {
    await lock.close();
    await rm(lockPath, { force: true });
  }
}

export async function getCvVerifyStatus(): Promise<string> {
  await ensureStateDir();
  const state = await readState();
  if (!state) return JSON.stringify({ status: "not_started" }, null, 2);
  const alive = state.status === "running" && isProcessAlive(state.pid);
  return JSON.stringify({
    runId: state.id,
    status: alive ? "running" : state.status === "running" ? "worker_exited_without_final_status" : state.status,
    pid: state.pid,
    startedAt: state.startedAt,
    finishedAt: state.finishedAt,
    exitCode: state.exitCode
  }, null, 2);
}

export async function getCvVerifyResult(): Promise<string> {
  await ensureStateDir();
  const state = await readState();
  if (!state) throw new Error("No cv-verify run has been recorded.");
  let log = "";
  try {
    log = await readFile(state.logPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const truncated = log.length > MAX_LOG_OUTPUT;
  if (truncated) log = log.slice(-MAX_LOG_OUTPUT);
  return JSON.stringify({
    runId: state.id,
    status: state.status,
    startedAt: state.startedAt,
    finishedAt: state.finishedAt,
    exitCode: state.exitCode,
    log,
    logTruncated: truncated
  }, null, 2);
}