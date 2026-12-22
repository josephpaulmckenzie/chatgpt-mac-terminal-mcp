import assert from "node:assert/strict";
import test, { before, after } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = await mkdtemp(join(tmpdir(), "mac-terminal-mcp-alias-it-"));
const primary = join(root, "primary");
const review = join(root, "review");
let client;

const output = result => (result.content ?? []).filter(item => item.type === "text").map(item => item.text).join("\n");

before(async () => {
  await mkdir(primary, { recursive: true });
  await mkdir(review, { recursive: true });
  await writeFile(join(primary, "scope.txt"), "PRIMARY_REPOSITORY_SENTINEL");
  await writeFile(join(review, "scope.txt"), "REVIEW_WORKTREE_SENTINEL");
  for (const repository of [primary, review]) {
    execFileSync("git", ["init", "-q"], { cwd: repository });
    execFileSync("git", ["config", "user.email", "mcp-test@example.invalid"], { cwd: repository });
    execFileSync("git", ["config", "user.name", "MCP Alias Test"], { cwd: repository });
    execFileSync("git", ["add", "scope.txt"], { cwd: repository });
    execFileSync("git", ["commit", "-qm", "initialize repository scope"], { cwd: repository });
  }

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve("dist/server.js")],
    env: {
      ...process.env,
      REPO: primary,
      ALLOWED_REPOS: "collectors-vault-review=" + review,
      ALLOWED_NPM_SCRIPTS: "",
      COMMAND_CENTER_LOG: join(root, "command-center.log"),
      MCP_SERVER_NAME: "repository-alias-it",
      HOME: root
    }
  });
  client = new Client({ name: "repository-alias-it-tests", version: "1.0.0" });
  await client.connect(transport);
});

after(async () => {
  await client?.close();
  await rm(root, { recursive: true, force: true });
});

test("repository aliases route read and Git tools to the selected worktree", async () => {
  const primaryRead = await client.callTool({ name: "read_file", arguments: { path: "scope.txt" } });
  const reviewRead = await client.callTool({ name: "read_file", arguments: { path: "scope.txt", repository: "collectors-vault-review" } });
  assert.equal(output(primaryRead), "PRIMARY_REPOSITORY_SENTINEL");
  assert.equal(output(reviewRead), "REVIEW_WORKTREE_SENTINEL");

  const reviewStatus = await client.callTool({ name: "git_status", arguments: { repository: "collectors-vault-review" } });
  assert.notEqual(reviewStatus.isError, true, output(reviewStatus));
  assert.match(output(reviewStatus), /## (master|main)/);
});

test("unknown repository aliases fail closed", async () => {
  const result = await client.callTool({ name: "read_file", arguments: { path: "scope.txt", repository: "not-configured" } });
  assert.equal(result.isError, true);
  assert.match(output(result), /Unknown repository 'not-configured'/);
});

test("preflight tickets are scoped to the selected repository", async () => {
  const preview = await client.callTool({
    name: "preview_write",
    arguments: {
      path: "new-review-file.txt",
      content: "review-only write",
      repository: "collectors-vault-review"
    }
  });
  assert.notEqual(preview.isError, true, output(preview));
  const ticket = JSON.parse(output(preview)).preflightToken;

  const wrongScope = await client.callTool({
    name: "write_file",
    arguments: {
      path: "new-review-file.txt",
      content: "review-only write",
      preflightToken: ticket
    }
  });
  assert.equal(wrongScope.isError, true);
  assert.match(output(wrongScope), /Preflight missing|file\/payload changed/i);
  await assert.rejects(readFile(join(primary, "new-review-file.txt")), { code: "ENOENT" });
  await assert.rejects(readFile(join(review, "new-review-file.txt")), { code: "ENOENT" });
});
