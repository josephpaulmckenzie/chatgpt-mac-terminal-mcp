import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { readRegularFile, resolveRepositoryFile } from "./fileSafety.js";

export type CommandRisk = "low" | "medium" | "high";

type PendingApproval = {
  id: string;
  repository: string;
  scriptPath: string;
  args: string[];
  sha256: string;
  risk: CommandRisk;
  requestedAt: string;
};

type ApprovedCommand = Omit<PendingApproval, "id" | "requestedAt"> & {
  approvalId: string;
  approvedAt: string;
};

type ApprovalFile = { version: 1; approvals: ApprovedCommand[] };

const MAX_APPROVALS = 200;
const MAX_PENDING = 100;
const PENDING_TTL_MS = 10 * 60_000;
const CONTROL = /[\u0000-\u001f\u007f]/;
const SHELL_META = /[;&|<>\x60$(){}*?!\n\r]/;

function classifyRisk(source: string): CommandRisk {
  if (/\b(rm|rmdir|unlink|kill|pkill|launchctl|shutdown|reboot)\b|\bgit\s+(push|reset|clean|checkout)\b|\baws\s+[^\n]*(delete|put|create|update|attach|detach|terminate|stop)\b|\b(terraform|pulumi)\s+(apply|destroy)\b|\bdeploy\b/i.test(source)) {
    return "high";
  }
  if (/\b(mkdir|mktemp|touch|cp|mv|npm|npx|node|python|perl|curl|wget)\b|>>?|\bwriteFile\b/i.test(source)) {
    return "medium";
  }
  return "low";
}

function parseCommand(command: string): { scriptPath: string; args: string[] } {
  if (command.length > 1000 || CONTROL.test(command) || SHELL_META.test(command)) {
    throw new Error("Only a plain bash script invocation is eligible; shell operators, expansions, and control characters are prohibited.");
  }
  const parts = command.trim().split(/\s+/);
  if (parts.shift() !== "bash" || parts.length < 1) {
    throw new Error("Approval requests must use: bash <repository-relative-script> [fixed arguments].");
  }
  const scriptPath = parts.shift() ?? "";
  if (!scriptPath || isAbsolute(scriptPath) || scriptPath.split(/[\\/]/).some(part => !part || part === "." || part === "..")) {
    throw new Error("The script path must be a safe repository-relative path.");
  }
  const args = parts.map(part => part.startsWith("~/") ? resolve(homedir(), part.slice(2)) : part);
  if (args.some(arg => CONTROL.test(arg))) throw new Error("Command arguments contain control characters.");
  return { scriptPath, args };
}

async function loadApprovalFile(path: string): Promise<ApprovalFile> {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error("Approval store must be a regular, non-symlink file.");
    if ((info.mode & 0o077) !== 0) throw new Error("Approval store permissions are too broad; expected owner-only access.");
    const parsed = JSON.parse(await readFile(path, "utf8")) as ApprovalFile;
    if (parsed.version !== 1 || !Array.isArray(parsed.approvals)) throw new Error("Unsupported approval store format.");
    return parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, approvals: [] };
    throw error;
  }
}

export class CommandApprovalStore {
  private readonly pending = new Map<string, PendingApproval>();
  private readonly filePath: string;
  private mutationQueue: Promise<void> = Promise.resolve();

  private async exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutationQueue.then(operation, operation);
    this.mutationQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  constructor(filePath = resolve(homedir(), ".config", "chatgpt-mac-terminal-mcp", "command-approvals.json")) {
    this.filePath = filePath;
  }

  async request(command: string, repository: string, repositoryRoot: string): Promise<PendingApproval> {
    const now = Date.now();
    for (const [id, pending] of this.pending) {
      if (now - Date.parse(pending.requestedAt) > PENDING_TTL_MS) this.pending.delete(id);
    }
    while (this.pending.size >= MAX_PENDING) {
      const oldest = this.pending.keys().next().value as string | undefined;
      if (!oldest) break;
      this.pending.delete(oldest);
    }
    const { scriptPath, args } = parseCommand(command);
    const scriptFile = await resolveRepositoryFile(repositoryRoot, scriptPath);
    const source = (await readRegularFile(scriptFile, 150_000)).toString("utf8");
    const sha256 = createHash("sha256").update(source).digest("hex");
    const pending: PendingApproval = {
      id: randomUUID(),
      repository,
      scriptPath,
      args,
      sha256,
      risk: classifyRisk(source),
      requestedAt: new Date().toISOString()
    };
    this.pending.set(pending.id, pending);
    return pending;
  }

  async approve(id: string, confirm: boolean, confirmHighRisk: boolean): Promise<ApprovedCommand> {
    return this.exclusive(async () => {
    if (!confirm) throw new Error("Explicit confirmation is required.");
    const pending = this.pending.get(id);
    if (!pending || Date.now() - Date.parse(pending.requestedAt) > PENDING_TTL_MS) {
      this.pending.delete(id);
      throw new Error("Approval request is missing, expired, or already used. Request approval again.");
    }
    if (pending.risk === "high" && !confirmHighRisk) {
      throw new Error("This script is classified high risk. A separate high-risk confirmation is required.");
    }
    const directory = dirname(this.filePath);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const directoryInfo = await lstat(directory);
    if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) throw new Error("Approval store directory must be a real directory, not a symlink.");
    await chmod(directory, 0o700);
    const current = await loadApprovalFile(this.filePath);
    const approved: ApprovedCommand = {
      approvalId: randomUUID(),
      repository: pending.repository,
      scriptPath: pending.scriptPath,
      args: pending.args,
      sha256: pending.sha256,
      risk: pending.risk,
      approvedAt: new Date().toISOString()
    };
    const approvals = current.approvals.filter(item =>
      !(item.repository === approved.repository &&
        item.scriptPath === approved.scriptPath &&
        JSON.stringify(item.args) === JSON.stringify(approved.args))
    );
    approvals.push(approved);
    const next: ApprovalFile = { version: 1, approvals: approvals.slice(-MAX_APPROVALS) };
    const temporary = this.filePath + "." + randomUUID() + ".tmp";
    await writeFile(temporary, JSON.stringify(next, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    await chmod(temporary, 0o600);
    await rename(temporary, this.filePath);
    this.pending.delete(id);
    return approved;
    });
  }

  async isApproved(command: string, repository: string, repositoryRoot: string): Promise<boolean> {
    let parsed: { scriptPath: string; args: string[] };
    try {
      parsed = parseCommand(command);
    } catch {
      return false;
    }
    const scriptFile = await resolveRepositoryFile(repositoryRoot, parsed.scriptPath).catch(() => null);
    if (!scriptFile) return false;
    const rootRelative = relative(await realpath(repositoryRoot), scriptFile);
    if (!rootRelative || rootRelative.startsWith(".." + sep) || rootRelative === "..") return false;
    const source = (await readRegularFile(scriptFile, 150_000)).toString("utf8");
    const sha256 = createHash("sha256").update(source).digest("hex");
    const stored = await loadApprovalFile(this.filePath);
    return stored.approvals.some(item =>
      item.repository === repository &&
      item.scriptPath === parsed.scriptPath &&
      JSON.stringify(item.args) === JSON.stringify(parsed.args) &&
      item.sha256 === sha256
    );
  }

  async revoke(approvalId: string): Promise<boolean> {
    return this.exclusive(async () => {
    const current = await loadApprovalFile(this.filePath);
    const approvals = current.approvals.filter(item => item.approvalId !== approvalId);
    if (approvals.length === current.approvals.length) return false;
    const directory = dirname(this.filePath);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
    const temporary = this.filePath + "." + randomUUID() + ".tmp";
    await writeFile(temporary, JSON.stringify({ version: 1, approvals }, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    await chmod(temporary, 0o600);
    await rename(temporary, this.filePath);
    return true;
    });
  }

  async list(): Promise<Array<Pick<ApprovedCommand, "approvalId" | "repository" | "scriptPath" | "args" | "sha256" | "risk" | "approvedAt">>> {
    await this.mutationQueue;
    const stored = await loadApprovalFile(this.filePath);
    return stored.approvals;
  }
}