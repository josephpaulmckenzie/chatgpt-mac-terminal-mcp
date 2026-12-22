import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandApprovalStore } from "../dist/commandApprovals.js";

async function fixture(t, script = "#!/usr/bin/env bash\nprintf 'safe\\n'\n") {
  const root = await mkdtemp(join(tmpdir(), "mcp-command-approval-"));
  const scripts = join(root, "scripts");
  await mkdir(scripts, { recursive: true });
  const scriptPath = join(scripts, "smoke.sh");
  await writeFile(scriptPath, script, { mode: 0o700 });
  const store = new CommandApprovalStore(join(root, "private", "approvals.json"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  return { root, scriptPath, store };
}

test("approval request inspects and hashes a script without executing it", async t => {
  const { root, scriptPath, store } = await fixture(t);
  const request = await store.request("bash scripts/smoke.sh --read-only", "test-repo", root);
  assert.equal(request.repository, "test-repo");
  assert.equal(request.scriptPath, "scripts/smoke.sh");
  assert.deepEqual(request.args, ["--read-only"]);
  assert.match(request.sha256, /^[a-f0-9]{64}$/);
  assert.equal(request.risk, "low");
  await assert.rejects(readFile(join(root, "execution-marker")), { code: "ENOENT" });
  assert.equal(await store.isApproved("bash scripts/smoke.sh --read-only", "test-repo", root), false);
});

test("approval is persistent and bound to exact repository, arguments, and script hash", async t => {
  const { root, store } = await fixture(t);
  const request = await store.request("bash scripts/smoke.sh --read-only", "test-repo", root);
  await store.approve(request.id, true, false);
  assert.equal(await store.isApproved("bash scripts/smoke.sh --read-only", "test-repo", root), true);
  assert.equal(await store.isApproved("bash scripts/smoke.sh --other", "test-repo", root), false);
  assert.equal(await store.isApproved("bash scripts/smoke.sh --read-only", "other-repo", root), false);
  const freshStore = new CommandApprovalStore(join(root, "private", "approvals.json"));
  assert.equal(await freshStore.isApproved("bash scripts/smoke.sh --read-only", "test-repo", root), true);
  const saved = JSON.parse(await readFile(join(root, "private", "approvals.json"), "utf8"));
  assert.equal(saved.approvals.length, 1);
  assert.equal(saved.approvals[0].sha256, request.sha256);
});

test("editing an approved script invalidates its approval", async t => {
  const { root, scriptPath, store } = await fixture(t);
  const request = await store.request("bash scripts/smoke.sh", "test-repo", root);
  await store.approve(request.id, true, false);
  await writeFile(scriptPath, "#!/usr/bin/env bash\nprintf 'changed\\n'\n");
  assert.equal(await store.isApproved("bash scripts/smoke.sh", "test-repo", root), false);
});

test("shell operators and path traversal are rejected", async t => {
  const { root, store } = await fixture(t);
  await assert.rejects(store.request("bash scripts/smoke.sh && whoami", "test-repo", root), /plain bash script invocation/);
  await assert.rejects(store.request("bash ../outside.sh", "test-repo", root), /repository-relative/);
  await assert.rejects(store.request("bash /tmp/outside.sh", "test-repo", root), /repository-relative/);
});

test("high-risk scripts require an additional explicit acknowledgement", async t => {
  const { root, store } = await fixture(t, "#!/usr/bin/env bash\nrm -rf /tmp/example\n");
  const request = await store.request("bash scripts/smoke.sh", "test-repo", root);
  assert.equal(request.risk, "high");
  await assert.rejects(store.approve(request.id, true, false), /separate high-risk confirmation/);
  const approved = await store.approve(request.id, true, true);
  assert.equal(approved.risk, "high");
});
test("approval revocation removes persisted authorization", async t => {
  const { root, store } = await fixture(t);
  const request = await store.request("bash scripts/smoke.sh", "test-repo", root);
  const approved = await store.approve(request.id, true, false);
  assert.equal(await store.isApproved("bash scripts/smoke.sh", "test-repo", root), true);
  assert.equal(await store.revoke(approved.approvalId), true);
  assert.equal(await store.isApproved("bash scripts/smoke.sh", "test-repo", root), false);
  assert.equal(await store.revoke(approved.approvalId), false);
});
