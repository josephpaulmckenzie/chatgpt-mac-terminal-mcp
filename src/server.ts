import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { spawn } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { isHighRiskFinding, PreflightTicketStore, scanSensitiveContent, sha256Text } from "./writePreflight.js";
import { deleteRegularFile, isProtectedRepositoryPath, readRegularFile, resolveRepositoryFile, writeRegularFile } from "./fileSafety.js";
import { homedir, tmpdir } from "node:os";
import { openSecureLog } from "./secureLog.js";
import { getCvVerifyResult, getCvVerifyStatus, startCvVerify } from "./cvVerify.js";
import { CommandApprovalStore } from "./commandApprovals.js";

const repoValue = process.env.REPO?.trim();
if (!repoValue) {
  throw new Error("REPO is required. Set it to the absolute path of the repository this MCP server may access.");
}
if (!isAbsolute(repoValue)) {
  throw new Error("REPO must be an absolute filesystem path.");
}

const DEFAULT_REPO = await realpath(resolve(repoValue));
const configuredRepositories = new Map<string, string>([["default", DEFAULT_REPO]]);
for (const entry of (process.env.ALLOWED_REPOS ?? "").split(";").map(value => value.trim()).filter(Boolean)) {
  const separator = entry.indexOf("=");
  if (separator <= 0) throw new Error("ALLOWED_REPOS entries must use alias=/absolute/path format, separated by semicolons.");
  const alias = entry.slice(0, separator).trim();
  const path = entry.slice(separator + 1).trim();
  if (!/^[a-zA-Z0-9_-]+$/.test(alias) || alias === "default") {
    throw new Error("ALLOWED_REPOS aliases must use letters, numbers, underscores, or hyphens; 'default' is reserved.");
  }
  if (!isAbsolute(path)) throw new Error(`Repository path for '${alias}' must be absolute.`);
  if (configuredRepositories.has(alias)) throw new Error(`Duplicate repository alias: ${alias}`);
  configuredRepositories.set(alias, await realpath(resolve(path)));
}
async function getRepository(alias = "default"): Promise<string> {
  const repository = configuredRepositories.get(alias);
  if (!repository) throw new Error(`Unknown repository '${alias}'. Available: ${[...configuredRepositories.keys()].join(", ")}`);
  return repository;
}
const COMMAND_CENTER_LOG_PATH = resolve(
  process.env.COMMAND_CENTER_LOG?.trim() ||
  resolve(tmpdir(), "chatgpt-mac-terminal-command-center.log")
);
const SERVER_NAME = process.env.MCP_SERVER_NAME?.trim() || "mac-terminal";
const configuredNpmScripts = (process.env.ALLOWED_NPM_SCRIPTS ?? "build,test,typecheck")
  .split(",")
  .map(script => script.trim())
  .filter(Boolean);

if (configuredNpmScripts.some(script => !/^[a-zA-Z0-9:_-]+$/.test(script))) {
  throw new Error("ALLOWED_NPM_SCRIPTS may contain only letters, numbers, colon, underscore, and hyphen.");
}

if (!configuredNpmScripts.includes("verify")) {
  configuredNpmScripts.push("verify");
}

const allowedNpmScripts = new Set(configuredNpmScripts);
const MAX_OUTPUT = 150_000;
const preflightTickets = new PreflightTicketStore();
const commandApprovals = new CommandApprovalStore();

async function currentFileSha256(path: string): Promise<string | null> {
  try {
    return sha256Text(await readRegularFile(path, MAX_OUTPUT));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}


const commandCenterLog = await openSecureLog(COMMAND_CENTER_LOG_PATH);

commandCenterLog.on("error", (error) => {
  process.stderr.write("[Command Center log error] " + error.message + "\n");
});

async function run(
  command: string,
  args: string[],
  timeout = 30_000,
  cwd = DEFAULT_REPO
): Promise<string> {
  const display = [command, ...args]
    .map(part => /\s/.test(part) ? JSON.stringify(part) : part)
    .join(" ");

  const startedAt = Date.now();
  const startedLabel = new Date(startedAt).toLocaleString();

  const supportsColor =
    Boolean(process.stderr.isTTY) &&
    !process.env.NO_COLOR &&
    process.env.TERM !== "dumb";

  const c = {
    reset: "\u001b[0m",
    cyan: "\u001b[36m",
    green: "\u001b[32m",
    red: "\u001b[31m",
    yellow: "\u001b[33m",
    muted: "\u001b[90m",
    bold: "\u001b[1m"
  };

  const paint = (value: string, color: string): string =>
    supportsColor ? color + value + c.reset : value;

  const panel = (rows: string[]): string => {
    const width = 58;
    const top = "╔" + "═".repeat(width) + "╗";
    const bottom = "╚" + "═".repeat(width) + "╝";
    const lines = rows.map(value =>
      "║ " + value.slice(0, width - 2).padEnd(width - 2) + " ║"
    );
    return [top, ...lines, bottom].join("\n");
  };

  const header = panel([
    "MAC TERMINAL  /  COMMAND CENTER",
    "MAC TERMINAL EXECUTION",
    "",
    "STATUS       RUNNING",
    "COMMAND      " + display,
    "STARTED      " + startedLabel
  ]);

  commandCenterLog.write(
    paint(header, c.cyan) +
    "\n\n" +
    paint("  LIVE OUTPUT", c.bold) +
    "\n  " + "─".repeat(54) + "\n\n"
  );

  return await new Promise<string>((resolveRun) => {
    let output = "";
    let truncated = false;
    let timedOut = false;
    let finished = false;

    const child = spawn(command, args, {
      cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"]
    });

    let timeoutHandle: NodeJS.Timeout | undefined;
    let killHandle: NodeJS.Timeout | undefined;

    const append = (chunk: Buffer): void => {
      const value = chunk.toString();

      // Preserve live command output in Terminal.
      commandCenterLog.write(value);

      // Preserve the original output for ChatGPT.
      const remaining = MAX_OUTPUT - output.length;

      if (remaining > 0) {
        output += value.slice(0, remaining);
      }

      if (value.length > remaining) {
        truncated = true;
      }
    };

    const finish = (exitCode: number, detail = ""): void => {
      if (finished) return;
      finished = true;

      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (killHandle) clearTimeout(killHandle);

      if (detail) {
        commandCenterLog.write(detail);
        const remaining = MAX_OUTPUT - output.length;

        if (remaining > 0) {
          output += detail.slice(0, remaining);
        } else {
          truncated = true;
        }
      }

      const elapsed = ((Date.now() - startedAt) / 1000).toFixed(2);
      const plain = output.replace(/\u001b\[[0-9;]*m/g, "");

      // Prefer the explicit "Passed: N" / "Failed: N" summaries emitted
      // by the CV shell suites. Restrict whitespace to one line so the old
      // fallback cannot mistake "Passed: 27\\nFailed: 0" for 27 failures.
      const passed =
        plain.match(/(?:^|\\n)[ \\t]*Passed:[ \\t]*(\\d+)[ \\t]*(?=\\r?$)/im)?.[1] ??
        plain.match(/\\b(\\d+)[ \\t]+passed\\b/i)?.[1];
      const failed =
        plain.match(/(?:^|\\n)[ \\t]*Failed:[ \\t]*(\\d+)[ \\t]*(?=\\r?$)/im)?.[1] ??
        plain.match(/\\b(\\d+)[ \\t]+failed\\b/i)?.[1];
      const filesPassed = plain.match(/Test Files\s+(\d+)\s+passed/i)?.[1];

      const status = exitCode === 0 ? "SUCCESS" : "FAILED";
      const statusColor = exitCode === 0 ? c.green : c.red;

      const rows = [
        "MAC TERMINAL  /  EXECUTION REPORT",
        "",
        "RESULT       " + status,
        "EXIT CODE    " + exitCode,
        "ELAPSED      " + elapsed + " seconds",
        ""
      ];

      if (passed !== undefined || failed !== undefined) {
        rows.push("TESTS PASSED " + (passed ?? "0"));
        rows.push("TESTS FAILED " + (failed ?? "0"));
      }

      if (filesPassed !== undefined) {
        rows.push("FILES PASSED " + filesPassed);
      }

      rows.push("");
      rows.push("COMMAND      " + display);

      const summary = panel(rows);

      commandCenterLog.write(
        "\n\n" +
        paint(summary, statusColor) +
        "\n"
      );

      const truncationNote = truncated
        ? "\n[ChatGPT output truncated at " + MAX_OUTPUT +
          " characters; full output was printed in Terminal.]"
        : "";

      resolveRun(
        header +
        "\n\nLIVE OUTPUT\n" +
        output +
        truncationNote +
        "\n\n" +
        summary +
        "\n"
      );
    };

    child.stdout.on("data", append);
    child.stderr.on("data", append);

    child.once("error", (error: Error) => {
      finish(127, "\n[spawn error] " + error.message);
    });

    child.once("close", (code, signal) => {
      const exitCode = timedOut ? 124 : (code ?? 1);

      const detail = timedOut
        ? "\n[Command timed out after " + timeout + "ms]"
        : signal
          ? "\n[Terminated by " + signal + "]"
          : "";

      finish(exitCode, detail);
    });

    timeoutHandle = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");

      killHandle = setTimeout(() => {
        child.kill("SIGKILL");
      }, 2_000);
    }, timeout);
  });
}

const server = new McpServer({
  name: SERVER_NAME,
  version: "1.0.0"
});

server.tool(
  "git_status",
  "Read-only Git status for the configured repository.",
  { repository: z.string().default("default") },
  async ({ repository }) => ({
    content: [{
      type: "text",
      text: await run("git", ["status", "--short", "--branch"], 30_000, await getRepository(repository))
    }]
  })
);

server.tool(
  "git_branches",
  "List local and remote Git branches.",
  { repository: z.string().default("default") },
  async ({ repository }) => ({
    content: [{
      type: "text",
      text: await run("git", ["branch", "--all", "--no-color"], 30_000, await getRepository(repository))
    }]
  })
);

server.tool(
  "git_log",
  "Show the latest 20 commits.",
  { repository: z.string().default("default") },
  async ({ repository }) => ({
    content: [{
      type: "text",
      text: await run("git", [
        "log", "-20",
        "--date=iso",
        "--pretty=format:%h %ad %an %s"
      ], 30_000, await getRepository(repository))
    }]
  })
);

server.tool(
  "search_code",
  "Search tracked repository source using Git grep.",
  { query: z.string().min(1).max(300), repository: z.string().default("default") },
  async ({ query, repository }) => ({
    content: [{
      type: "text",
      text: await run("git", [
        "grep", "-n", "-I", "-E", query, "--", ".",
        ":(exclude,icase,glob)**/.env", ":(exclude,icase,glob)**/.env.*",
        ":(exclude,icase,glob)**/.aws/**", ":(exclude,icase,glob)**/.ssh/**",
        ":(exclude,icase,glob)**/*.pem", ":(exclude,icase,glob)**/*.key", ":(exclude,icase,glob)**/*.p12", ":(exclude,icase,glob)**/*.pfx",
        ":(exclude,icase,glob)**/*secret*", ":(exclude,icase,glob)**/*credential*"
      ], 30_000, await getRepository(repository))
    }]
  })
);

server.tool(
  "read_file",
  "Read a repository file, excluding sensitive files and paths outside the repository.",
  { path: z.string().min(1).max(500), repository: z.string().default("default") },
  async ({ path, repository }) => {
    try {
      const file = await resolveRepositoryFile(await getRepository(repository), path);
      const content = (await readRegularFile(file, MAX_OUTPUT)).toString("utf8");

      return {
        content: [{
          type: "text",
          text: content.slice(0, MAX_OUTPUT)
        }]
      };
    } catch (error) {
      return {
        isError: true,
        content: [{
          type: "text",
          text: String(error)
        }]
      };
    }
  }
);

server.tool(
  "preview_write",
  "Read-only preflight for a proposed write. Reports file hashes and possible sensitive content. Returns a short-lived token required by write_file.",
  {
    path: z.string().trim().min(1).max(500),
    content: z.string().max(MAX_OUTPUT),
    overwrite: z.boolean().default(false),
    repository: z.string().default("default")
  },
  async ({ path, content, overwrite, repository }) => {
    try {
      const repo = await getRepository(repository);
      const target = await resolveRepositoryFile(repo, path, true);
      const currentSha256 = await currentFileSha256(target);
      if (currentSha256 !== null && !overwrite) {
        throw new Error("Target exists; set overwrite=true to preview an overwrite.");
      }
      const proposedSha256 = sha256Text(content);
      const findings = scanSensitiveContent(content);
      const preflightToken = preflightTickets.issue({
        operation: "write", repository: repo, path, overwrite,
        currentSha256, proposedSha256, findings
      });
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            operation: "write", repository, path, overwrite,
            currentSha256, proposedSha256,
            bytes: Buffer.byteLength(content, "utf8"),
            findings,
            reviewRequired: findings.some(isHighRiskFinding),
            informationalFindings: findings.filter(finding => !isHighRiskFinding(finding)).length,
            preflightToken, tokenExpiresInSeconds: 300
          }, null, 2)
        }]
      };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: String(error) }] };
    }
  }
);

server.tool(
  "write_file",
  "Create or update a regular file only after preview_write. The one-use token binds the exact repository, path, content hash, and current file hash.",
  {
    path: z.string().trim().min(1).max(500),
    content: z.string().max(MAX_OUTPUT),
    overwrite: z.boolean().default(false),
    preflightToken: z.string().min(1).max(100),
    acknowledgeFindings: z.boolean().default(false),
    repository: z.string().default("default")
  },
  async ({ path, content, overwrite, preflightToken, acknowledgeFindings, repository }) => {
    try {
      const repo = await getRepository(repository);
      const target = await resolveRepositoryFile(repo, path, true);
      const currentSha256 = await currentFileSha256(target);
      const proposedSha256 = sha256Text(content);
      const ticket = preflightTickets.consume(preflightToken, {
        operation: "write", repository: repo, path, overwrite,
        currentSha256, proposedSha256
      });
      if (!ticket) {
        throw new Error("Preflight missing, expired, already used, or file/payload changed. Run preview_write again.");
      }
      const highRiskFindings = ticket.findings.filter(isHighRiskFinding);
      if (highRiskFindings.length > 0 && !acknowledgeFindings) {
        throw new Error("Preflight found high-risk credentials or private-key material. Review findings and explicitly acknowledge them.");
      }
      if (!overwrite) {
        await writeRegularFile(target, content, false, null);
      } else {
        await writeRegularFile(target, content, true, currentSha256);
      }
      return {
        content: [{
          type: "text",
          text: (overwrite ? "Updated " : "Created ") + path + " (" + Buffer.byteLength(content, "utf8") + " bytes; preflight verified)."
        }]
      };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: String(error) }] };
    }
  }
);


server.tool(
  "preview_delete",
  "Read-only preflight for deleting a regular file. Reports its SHA-256 and returns a short-lived token required by delete_file.",
  {
    path: z.string().trim().min(1).max(500),
    repository: z.string().default("default")
  },
  async ({ path, repository }) => {
    try {
      const repo = await getRepository(repository);
      const target = await resolveRepositoryFile(repo, path);
      const currentSha256 = await currentFileSha256(target);
      if (currentSha256 === null) throw new Error("Target no longer exists.");
      const preflightToken = preflightTickets.issue({
        operation: "delete", repository: repo, path, overwrite: false,
        currentSha256, proposedSha256: null, findings: []
      });
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            operation: "delete", repository, path, currentSha256,
            preflightToken, tokenExpiresInSeconds: 300
          }, null, 2)
        }]
      };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: String(error) }] };
    }
  }
);

server.tool(
  "delete_file",
  "Delete one regular file only after preview_delete. Requires confirm=true and a one-use token bound to the current file hash.",
  {
    path: z.string().trim().min(1).max(500),
    confirm: z.literal(true),
    preflightToken: z.string().min(1).max(100),
    repository: z.string().default("default")
  },
  async ({ path, preflightToken, repository }) => {
    try {
      const repo = await getRepository(repository);
      const target = await resolveRepositoryFile(repo, path);
      const currentSha256 = await currentFileSha256(target);
      const ticket = preflightTickets.consume(preflightToken, {
        operation: "delete", repository: repo, path, overwrite: false,
        currentSha256, proposedSha256: null
      });
      if (!ticket) {
        throw new Error("Preflight missing, expired, already used, or file changed. Run preview_delete again.");
      }
      if (currentSha256 === null) throw new Error("Target no longer exists.");
      await deleteRegularFile(target, currentSha256);
      return {
        content: [{
          type: "text",
          text: "Deleted " + path + " (preflight verified)."
        }]
      };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: String(error) }] };
    }
  }
);

server.tool(
  "git_diff",
  "Show Git changes while excluding credential files and sensitive paths. An explicitly selected sensitive path is rejected.",
  {
    staged: z.boolean().default(false),
    path: z.string().trim().min(1).max(500).optional(),
    repository: z.string().default("default")
  },
  async ({ staged, path, repository }) => {
    const args = ["diff", "--no-ext-diff", "--no-color"];
    if (staged) args.push("--cached");
    const exclusions = [
      ":(exclude,icase,glob)**/.env",
      ":(exclude,icase,glob)**/.env.*",
      ":(exclude,icase,glob)**/.aws/**",
      ":(exclude,icase,glob)**/.ssh/**",
      ":(exclude,icase,glob)**/*.pem",
      ":(exclude,icase,glob)**/*.key",
      ":(exclude,icase,glob)**/*.p12",
      ":(exclude,icase,glob)**/*.pfx",
      ":(exclude,icase,glob)**/*secret*",
      ":(exclude,icase,glob)**/*credential*"
    ];
    if (path !== undefined) {
      const normalized = path.replaceAll("\\", "/");
      const segments = normalized.split("/");
      if (
        isAbsolute(path) ||
        segments.some(segment => segment === "." || segment === ".." || segment.length === 0) ||
        /[\u0000-\u001f]/.test(path) ||
        path.startsWith(":") ||
        isProtectedRepositoryPath(normalized)
      ) {
        return {
          isError: true,
          content: [{ type: "text", text: "Diff path must be a safe, non-sensitive repository-relative path." }]
        };
      }
      args.push("--", ":(literal)" + normalized, ...exclusions);
    } else {
      args.push("--", ".", ...exclusions);
    }

    return {
      content: [{
        type: "text",
        text: await run("git", args, 30_000, await getRepository(repository))
      }]
    };
  }
);

server.tool(
  "run_npm_script",
  "Run one npm script explicitly included in ALLOWED_NPM_SCRIPTS for the configured repository.",
  {
    script: z.string().trim().min(1).max(100).regex(/^[a-zA-Z0-9:_-]+$/),
    repository: z.string().default("default")
  },
  async ({ script, repository }) => {
    const repo = await getRepository(repository);
    const packageJson = JSON.parse(
      await readFile(resolve(repo, "package.json"), "utf8")
    );

    if (!allowedNpmScripts.has(script)) {
      return {
        isError: true,
        content: [{
          type: "text",
          text: `Script is not in ALLOWED_NPM_SCRIPTS: ${script}`
        }]
      };
    }

    if (!packageJson.scripts?.[script]) {
      return {
        isError: true,
        content: [{
          type: "text",
          text: `Script not found in package.json: ${script}`
        }]
      };
    }

    return {
      content: [{
        type: "text",
        text: await run("npm", ["--ignore-scripts", "run", script], 600_000, repo)
      }]
    };
  }
);

server.tool(
  "start_cv_verify",
  "Start the full cv-verify suite in a detached worker. Returns immediately with a run ID; use the status and result tools to monitor it.",
  { repository: z.string().default("default") },
  async ({ repository }) => {
    try { return { content: [{ type: "text", text: await startCvVerify(await getRepository(repository)) }] }; }
    catch (error) { return { isError: true, content: [{ type: "text", text: String(error instanceof Error ? error.message : error) }] }; }
  }
);

server.tool(
  "get_cv_verify_status",
  "Check whether the most recent full cv-verify run is still running or has completed.",
  {},
  async () => {
    try { return { content: [{ type: "text", text: await getCvVerifyStatus() }] }; }
    catch (error) { return { isError: true, content: [{ type: "text", text: String(error instanceof Error ? error.message : error) }] }; }
  }
);

server.tool(
  "get_cv_verify_result",
  "Retrieve the final exit code and captured output from the most recent cv-verify run.",
  {},
  async () => {
    try { return { content: [{ type: "text", text: await getCvVerifyResult() }] }; }
    catch (error) { return { isError: true, content: [{ type: "text", text: String(error instanceof Error ? error.message : error) }] }; }
  }
);


server.tool(
  "request_command_approval",
  "Request approval for one exact Bash script invocation in the selected repository. The script is inspected and SHA-256 pinned; no command is executed.",
  {
    command: z.string().trim().min(1).max(1000),
    repository: z.string().default("default")
  },
  async ({ command, repository }) => {
    try {
      const request = await commandApprovals.request(command, repository, await getRepository(repository));
      return { content: [{ type: "text", text: JSON.stringify({
        requestId: request.id,
        command: ["bash", request.scriptPath, ...request.args].join(" "),
        repository: request.repository,
        scriptSha256: request.sha256,
        risk: request.risk,
        requestedAt: request.requestedAt,
        executesNothing: true,
        approvalRequired: true
      }, null, 2) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: String(error instanceof Error ? error.message : error) }] };
    }
  }
);

server.tool(
  "approve_command",
  "Persist explicit user approval for a pending exact Bash script invocation. High-risk scripts require confirmHighRisk=true as a separate acknowledgement.",
  {
    requestId: z.string().uuid(),
    confirm: z.literal(true),
    confirmHighRisk: z.boolean().default(false)
  },
  async ({ requestId, confirm, confirmHighRisk }) => {
    try {
      const approved = await commandApprovals.approve(requestId, confirm, confirmHighRisk);
      return { content: [{ type: "text", text: JSON.stringify({
        approved: true,
        approvalId: approved.approvalId,
        repository: approved.repository,
        scriptPath: approved.scriptPath,
        args: approved.args,
        scriptSha256: approved.sha256,
        risk: approved.risk,
        approvedAt: approved.approvedAt,
        persistent: true,
        restartRequired: false
      }, null, 2) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: String(error instanceof Error ? error.message : error) }] };
    }
  }
);

server.tool(
  "list_command_approvals",
  "List persistent exact Bash script approvals and their pinned SHA-256 hashes.",
  {},
  async () => {
    try {
      return { content: [{ type: "text", text: JSON.stringify(await commandApprovals.list(), null, 2) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: String(error instanceof Error ? error.message : error) }] };
    }
  }
);


server.tool(
  "revoke_command_approval",
  "Revoke one persistent command approval by its approvalId.",
  { approvalId: z.string().uuid() },
  async ({ approvalId }) => {
    try {
      const revoked = await commandApprovals.revoke(approvalId);
      return { content: [{ type: "text", text: JSON.stringify({ revoked, approvalId }, null, 2) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: String(error instanceof Error ? error.message : error) }] };
    }
  }
);

server.tool(
  "run_command",
  "Execute exact allowlisted diagnostics and toolkit test suites. cv-verify runs asynchronously; use its status/result tools. Toolkit tests are restricted to cv-toolkit.",
  { command: z.string().trim().min(1).max(300), repository: z.string().default("default") },
  async ({ command, repository }) => {
    const repo = await getRepository(repository);
    const parts = command.trim().split(/\s+/);
    const executable = parts.shift() ?? "";
    const args = parts.map(part => part.startsWith("~/") ? resolve(homedir(), part.slice(2)) : part);

    const allowedCommands = [
      ["pwd"],
      ["date"],
      ["whoami"],
      ["hostname"],
      ["node", "--version"],
      ["node", "-v"],
      ["npm", "--version"],
      ["npm", "-v"],
      ["ls"],
      ["ls", "-la"],
      ["ls", "-la", "."],
      ["du", "-sh", "."],
      ["find", ".", "-maxdepth", "2", "-type", "f"],
      ["git", "status"],
      ["git", "status", "--short"],
      ["git", "status", "--branch"],
      ["git", "status", "--porcelain"],
      ["git", "status", "--porcelain=v1"],
      ["git", "status", "--short", "--branch"],
      ["git", "log", "-5", "--oneline"],
      ["git", "log", "-10", "--oneline"],
      ["git", "log", "-20", "--oneline"],
      ["git", "branch", "--all", "--no-color"],
      ["git", "branch", "--show-current"],
      ["git", "remote", "-v"],
      ["git", "rev-parse", "--show-toplevel"],
      ["git", "rev-parse", "--abbrev-ref", "HEAD"],
      ["git", "rev-parse", "HEAD"],
      ["git", "diff", "--stat"],
      ["git", "diff", "--check"],
      ["git", "diff", "--name-only"],
      ["git", "diff", "--cached", "--stat"],
      ["git", "diff", "--cached", "--check"],
      ["git", "diff", "--cached", "--name-only"],
      // Dedicated, no-argument verification entry point; never invoke through a shell.
      ["cv-verify"],
      // CybermanMac Go tests: fixed argv, executed only from its mac-agent module.
      ["go", "test", "./..."],
      // Restart only through the repository's reviewed, fixed connector-maintenance script.
      ["bash", "scripts/restart-mcp-connector.sh"],
      // Fixed test entry points; bash receives constant argv and is never given user-authored shell text.
      ["bash", "bin/cv-self-test", "--source-only"],
      ["bash", "bin/cv-integration-test"],
      ["bash", "bin/cv-hardening-test"],
      ["bash", "-n", "bin/cv", "bin/cv-self-test", "bin/cv-integration-test", "bin/cv-hardening-test"],
    ];

    const builtInApproved = allowedCommands.some(
      candidate =>
        candidate.length === parts.length + 1 &&
        candidate[0] === executable &&
        candidate.slice(1).every((value, index) => value === args[index])
    );
    const approvedScript = executable === "bash" &&
      await commandApprovals.isApproved(command, repository, repo);

    if (!builtInApproved && !approvedScript) {
      return {
        isError: true,
        content: [{
          type: "text",
          text: "Command not approved. Read-only commands only."
        }]
      };
    }

    const isCvVerify = executable === "cv-verify" && args.length === 0;
    const isConnectorRestart = executable === "bash" && args.length === 1 && args[0] === "scripts/restart-mcp-connector.sh";
    const isToolkitTest = executable === "bash" && (
      (args.length === 2 && args[0] === "bin/cv-self-test" && args[1] === "--source-only") ||
      (args.length === 1 && ["bin/cv-integration-test", "bin/cv-hardening-test"].includes(args[0])) ||
      (args[0] === "-n")
    );
    const isCybermanGoTest = executable === "go" && args.length === 2 && args[0] === "test" && args[1] === "./...";
    if (isToolkitTest && repository !== "cv-toolkit") {
      return { isError: true, content: [{ type: "text", text: "Toolkit test commands are restricted to the cv-toolkit repository alias." }] };
    }
    if (isCybermanGoTest && repository !== "cybermanmac") {
      return { isError: true, content: [{ type: "text", text: "Go test commands are restricted to the cybermanmac repository alias." }] };
    }
    if (isConnectorRestart && repository !== "chatgpt-mac-terminal-mcp") {
      return { isError: true, content: [{ type: "text", text: "Connector restart is restricted to the chatgpt-mac-terminal-mcp repository alias." }] };
    }
    const executablePath = isCvVerify ? resolve(homedir(), "bin", "cv-verify") : executable;
    const timeout = (isCvVerify || isToolkitTest || isCybermanGoTest || isConnectorRestart) ? 20 * 60_000 : 30_000;
    if (isCvVerify) {
      try { return { content: [{ type: "text", text: await startCvVerify(repo) }] }; }
      catch (error) { return { isError: true, content: [{ type: "text", text: String(error instanceof Error ? error.message : error) }] }; }
    }

    const executionCwd = isCybermanGoTest ? resolve(repo, "mac-agent") : repo;
    const output = await run(executablePath, args, timeout, executionCwd);
    return { content: [{ type: "text", text: output }] };
  }
);


server.tool(
  "run_local_command",
  "Run a user-authorized local shell command in the selected repository. Supports normal shell syntax, scripts, builds, tests, Git, Docker, and local administration. This tool runs with the Mac user's permissions; inspect commands before execution and do not use it to create or modify AWS resources.",
  {
    command: z.string().trim().min(1).max(10_000),
    repository: z.string().default("default"),
    timeoutMs: z.number().int().min(1_000).max(1_200_000).default(120_000)
  },
  async ({ command, repository, timeoutMs }) => {
    const repo = await getRepository(repository);
    const shell = process.platform === "darwin" ? "/bin/zsh" : "/bin/bash";
    const output = await run(shell, ["-c", command], timeoutMs, repo);
    return { content: [{ type: "text", text: output }] };
  }
);


async function runGit(args: string[], cwd: string): Promise<string> {
  return await new Promise<string>((resolveGit, rejectGit) => {
    const child = spawn("git", args, { cwd, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let timedOut = false;
    let truncated = false;
    let settled = false;
    const maxOutput = 1_000_000;
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 2_000).unref();
    }, 120_000);
    const append = (chunk: Buffer): void => {
      const value = chunk.toString("utf8");
      const remaining = maxOutput - output.length;
      if (remaining > 0) output += value.slice(0, remaining);
      if (value.length > remaining) truncated = true;
    };
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) rejectGit(error);
      else resolveGit(output.trim());
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    child.once("error", error => finish(error));
    child.once("close", code => {
      if (timedOut) return finish(new Error("Git command timed out."));
      if (truncated) return finish(new Error("Git output exceeded the 1 MB safety limit; refusing to continue with incomplete data."));
      if (code !== 0) return finish(new Error("Git command failed (exit " + (code ?? 1) + "): " + output.trim()));
      finish();
    });
  });
}


function validateGitStagePath(path: string): string {
  const normalized = path.replaceAll("\\", "/");
  const segments = normalized.split("/");
  if (
    !normalized.trim() ||
    isAbsolute(path) ||
    path.startsWith(":") ||
    path.startsWith("-") ||
    segments.some(segment => !segment || segment === "." || segment === "..") ||
    /[\u0000-\u001f]/.test(path) ||
    isProtectedRepositoryPath(normalized)
  ) {
    throw new Error("Git staging accepts only safe, repository-relative file paths; protected paths are prohibited.");
  }
  return normalized;
}

server.tool(
  "git_add",
  "Stage only explicitly named, existing regular files in the selected repository. Requires confirm=true; rejects protected paths, symlinks, directories, and path traversal.",
  {
    paths: z.array(z.string().trim().min(1).max(500)).min(1).max(100),
    confirm: z.literal(true),
    repository: z.string().default("default")
  },
  async ({ paths, repository }) => {
    try {
      const repo = await getRepository(repository);
      const normalizedPaths = paths.map(validateGitStagePath);
      if (new Set(normalizedPaths).size !== normalizedPaths.length) {
        throw new Error("Duplicate paths are not allowed in one staging request.");
      }
      for (const path of normalizedPaths) {
        await resolveRepositoryFile(repo, path);
      }
      await runGit(["add", "--", ...normalizedPaths.map(path => ":(literal)" + path)], repo);
      const status = await runGit(["status", "--short"], repo);
      return { content: [{ type: "text", text: JSON.stringify({
        success: true, stagedPaths: normalizedPaths, status
      }, null, 2) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: String(error instanceof Error ? error.message : error) }] };
    }
  }
);

server.tool(
  "git_commit",
  "Commit the currently staged changes only. Requires confirm=true and a non-empty commit message; refuses protected staged paths and detected high-risk credentials.",
  {
    message: z.string().trim().min(1).max(200),
    confirm: z.literal(true),
    repository: z.string().default("default")
  },
  async ({ message, repository }) => {
    try {
      if (/[\u0000-\u001f]/.test(message)) throw new Error("Commit message must not contain control characters.");
      const repo = await getRepository(repository);
      const stagedNames = await runGit(["diff", "--cached", "--name-only", "-z"], repo);
      const stagedPaths = stagedNames.split("\0").filter(Boolean);
      if (stagedPaths.length === 0) throw new Error("There are no staged changes to commit.");
      for (const path of stagedPaths) validateGitStagePath(path);
      await runGit(["diff", "--cached", "--check"], repo);
      const stagedDiff = await runGit(["diff", "--cached", "--no-ext-diff", "--no-color"], repo);
      if (scanSensitiveContent(stagedDiff).some(isHighRiskFinding)) {
        throw new Error("Staged changes contain a possible credential or private key. Review and remove it before committing.");
      }
      await runGit(["commit", "-m", message], repo);
      const [head, summary] = await Promise.all([
        runGit(["rev-parse", "HEAD"], repo),
        runGit(["show", "--stat", "--oneline", "--summary", "HEAD"], repo)
      ]);
      return { content: [{ type: "text", text: JSON.stringify({
        success: true, commit: head, message, stagedPaths, summary
      }, null, 2) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: String(error instanceof Error ? error.message : error) }] };
    }
  }
);

server.tool(
  "git_push",
  "Push the current local branch to its configured upstream using a normal non-force push. Requires confirm=true; refuses detached, upstream-less, or tracked-dirty working trees and verifies the remote commit.",
  { confirm: z.literal(true), repository: z.string().default("default") },
  async ({ repository }) => {
    try {
      const repo = await getRepository(repository);
      const branch = await runGit(["rev-parse", "--abbrev-ref", "HEAD"], repo);
      if (!branch || branch === "HEAD") throw new Error("Cannot push from a detached HEAD.");
      const upstream = await runGit(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], repo);
      if (!upstream) throw new Error("Current branch has no configured upstream.");
      const remote = await runGit(["config", "--get", "branch." + branch + ".remote"], repo);
      const mergeRef = await runGit(["config", "--get", "branch." + branch + ".merge"], repo);
      if (!remote || remote === "." || !mergeRef?.startsWith("refs/heads/")) {
        throw new Error("Current branch does not have a pushable remote branch upstream.");
      }
      const status = await runGit(["status", "--porcelain=v1", "--untracked-files=all"], repo);
      const trackedChanges = status.split("\n").filter(line => line && !line.startsWith("??"));
      if (trackedChanges.length > 0) {
        throw new Error("Tracked changes remain. Commit or unstage them before pushing.");
      }
      const remoteBranch = mergeRef.slice("refs/heads/".length);
      await runGit(["push", "--porcelain", remote, "HEAD:" + mergeRef], repo);
      const remoteRef = await runGit(["ls-remote", "--heads", remote, mergeRef], repo);
      const remoteHead = remoteRef.split(/\s+/)[0] ?? "";
      const localHead = await runGit(["rev-parse", "HEAD"], repo);
      if (!remoteHead || remoteHead !== localHead) {
        throw new Error("Push verification failed: remote branch does not point to the local HEAD.");
      }
      return { content: [{ type: "text", text: JSON.stringify({
        success: true, branch, upstream, remote, remoteBranch, commit: localHead,
        push: "verified", untrackedFilesLeftUnchanged: status.split("\n").filter(line => line.startsWith("??")).length
      }, null, 2) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: String(error instanceof Error ? error.message : error) }] };
    }
  }
);

server.tool(
  "git_sync",
  "Safely fast-forward the current branch from its configured remote upstream. Requires confirm=true and a clean working tree; refuses ahead, divergent, detached, or upstream-less branches.",
  { confirm: z.literal(true), repository: z.string().default("default") },
  async ({ repository }) => {
    try {
      const repo = await getRepository(repository);
      const initialStatus = await runGit(["status", "--porcelain=v1", "--untracked-files=all"], repo);
      if (initialStatus) throw new Error("Working tree is not clean. Commit, stash, or remove changes before syncing.");
      const branch = await runGit(["rev-parse", "--abbrev-ref", "HEAD"], repo);
      if (!branch || branch === "HEAD") throw new Error("Cannot sync from a detached HEAD. Check out a local branch first.");
      const upstream = await runGit(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], repo);
      if (!upstream) throw new Error("Current branch has no configured upstream.");
      const remote = await runGit(["config", "--get", "branch." + branch + ".remote"], repo);
      if (!remote || remote === ".") throw new Error("The configured upstream is not backed by a fetchable remote.");
      await runGit(["fetch", "--no-tags", remote], repo);
      if (await runGit(["status", "--porcelain=v1", "--untracked-files=all"], repo)) {
        throw new Error("Working tree changed during fetch. No merge was attempted; inspect the repository before retrying.");
      }
      if (await runGit(["rev-parse", "--abbrev-ref", "HEAD"], repo) !== branch) {
        throw new Error("Checked-out branch changed during fetch. No merge was attempted.");
      }
      const counts = await runGit(["rev-list", "--left-right", "--count", "HEAD...@{upstream}"], repo);
      const match = counts.match(/^(\d+)\s+(\d+)$/);
      if (!match) throw new Error("Could not determine local/upstream commit distance.");
      const ahead = Number(match[1]);
      const behind = Number(match[2]);
      if (ahead > 0 && behind > 0) throw new Error("Local and upstream branches have diverged (ahead " + ahead + ", behind " + behind + "). Automatic sync is refused.");
      if (ahead > 0) throw new Error("Local branch is ahead of upstream by " + ahead + " commit(s). Nothing was changed.");
      let action = "already-up-to-date";
      if (behind > 0) {
        await runGit(["merge", "--ff-only", "@{upstream}"], repo);
        action = "fast-forwarded";
      }
      if (await runGit(["status", "--porcelain=v1", "--untracked-files=all"], repo)) {
        throw new Error("Post-sync verification found working-tree changes. Inspect the repository immediately.");
      }
      const [head, upstreamHead] = await Promise.all([
        runGit(["rev-parse", "HEAD"], repo),
        runGit(["rev-parse", "@{upstream}"], repo)
      ]);
      if (head !== upstreamHead) throw new Error("Post-sync verification failed: HEAD does not match the upstream commit.");
      return { content: [{ type: "text", text: JSON.stringify({
        success: true, action, branch, upstream, fetchedRemote: remote,
        commitsFastForwarded: behind, head, workingTree: "clean"
      }, null, 2) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: String(error instanceof Error ? error.message : error) }] };
    }
  }
);


const transport = new StdioServerTransport();
await server.connect(transport);