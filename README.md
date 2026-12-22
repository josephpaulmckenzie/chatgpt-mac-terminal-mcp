# ChatGPT Mac Terminal MCP

A local [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server that connects ChatGPT to a deliberately scoped set of developer tools on a Mac. This project packages the implementation used for the original Collectors Vault Mac Terminal connection and makes its repository scope configurable for other projects.

The server exposes twenty-three tools:

- `git_sync` (explicitly confirmed, clean-tree-only fast-forward from the configured upstream; refuses ahead/diverged histories)
- `git_add` (explicit confirmation; stages only explicitly named regular files; rejects protected paths and symlinks)
- `git_commit` (explicit confirmation; commits staged changes only; rejects protected paths and detected high-risk credentials)
- `git_push` (explicit confirmation; normal non-force push to the current branch's configured upstream; verifies the remote commit)
- `git_status`
- `git_branches`
- `git_log`
- `search_code`
- `read_file`
- `preview_write` (read-only content scan and hash-bound approval ticket)
- `write_file` (requires a matching, one-use `preview_write` ticket)
- `preview_delete` (read-only file hash and approval ticket)
- `delete_file` (requires a matching, one-use `preview_delete` ticket)
- `run_npm_script`
- `run_command` (exact built-in allowlist plus explicitly approved, SHA-256-pinned Bash scripts; `cv-verify` delegates to the asynchronous runner)
- `run_local_command` (standing-authorized local shell access in a selected repository, with configurable execution timeout)
- `request_command_approval`, `approve_command`, `list_command_approvals`, and `revoke_command_approval` (explicit, persistent script approvals)
- `start_cv_verify` (starts the full verification in a detached worker and returns a run ID immediately)
- `get_cv_verify_status` (checks the most recent run state)
- `get_cv_verify_result` (returns the recorded exit code and captured log)
- `git_diff`

Every write and deletion must first pass its matching preflight tool. Write preflight scans proposed content for likely names, email addresses, phone numbers, street addresses, local filesystem paths, AWS access keys, GitHub tokens, and private-key markers. Sensitive values are redacted in findings. Possible names are treated as review candidates, not verified identities. A preflight ticket expires after five minutes, is single-use, and is bound to the exact repository, path, operation, and SHA-256 hashes of the current and proposed content. Changes between preview and execution invalidate the ticket. Findings require explicit acknowledgement on the write call. These checks are heuristics, not a guarantee that all sensitive information will be detected.

Git write operations are exposed as dedicated tools, not as shell commands. `git_add` requires a list of exact repository-relative file paths and `confirm=true`; it rejects path traversal, symlinks, directories, and protected credential paths. `git_commit` requires a message and `confirm=true`, commits only the index, checks whitespace errors, and scans the staged diff for high-risk credential/private-key patterns. `git_push` requires `confirm=true`, a configured upstream, and no tracked working-tree changes; it performs a normal non-force push and verifies that the remote branch points to the local commit. Untracked files are left untouched. These operations are not available through `run_command`.

`run_local_command` is the general-purpose local development runner. It executes the supplied shell command in the selected repository using the Mac user account, so it can run scripts, builds, tests, Git, Docker, and other local tools without per-command script approvals. It is intentionally powerful and is not a sandbox; only use it for work the user has authorized. Do not use it to create or modify AWS resources. The narrower `run_command` allowlist and hash-bound approval tools remain available for workflows that need those controls.

The command runner is intentionally allowlisted. It is not a general-purpose remote shell. It includes four exact toolkit test commands (`bash bin/cv-self-test --source-only`, `bash bin/cv-integration-test`, `bash bin/cv-hardening-test`, and the fixed `bash -n` syntax check), and those commands are accepted only when the selected repository alias is `cv-toolkit`. The server passes constant arguments directly to Bash; arbitrary Bash flags, shell expressions, and unapproved scripts are rejected; approved scripts remain bound to one repository alias and exact arguments. Test commands have a 20-minute timeout. `write_file` and `delete_file` reject sensitive paths and symlinks, and use no-follow file handles plus descriptor-based identity/content checks. Writes and deletions are serialized per path inside one MCP process. This is not an inter-process lock: another local process can still modify or replace a target concurrently. Node's standard filesystem API does not provide a fully race-free directory-descriptor-relative unlink operation, so hostile concurrent parent-directory or leaf replacement remains outside the guarantee. New files are created exclusively with restrictive permissions; updating an existing file requires `overwrite=true`. `read_file` rejects symlinks in every path component and caps reads at the output limit. `search_code` and `git_diff` exclude common credential directories, environment files, and key/certificate files (case-insensitively); `git_diff` also rejects explicitly requested sensitive paths. `run_npm_script` executes repository-defined code: only use it in repositories you trust. It passes `--ignore-scripts` to prevent npm pre/post lifecycle hooks, but the explicitly selected script itself is not sandboxed.


### Approval-gated local Bash scripts

The MCP server can request approval for one exact Bash script invocation through `request_command_approval`. Requests are limited to regular, repository-relative scripts under the selected repository alias. Shell operators, shell expansion, absolute script paths, and path traversal are rejected. The request inspects the script but does not execute it.

The user must explicitly approve the returned request ID through `approve_command`. The approval binds the selected repository alias, exact argument list, script path, and SHA-256 of the script contents. `run_command` executes the script only when that exact approval exists and the script hash still matches. Editing the script, changing arguments, or selecting another repository invalidates the approval. Approvals are persistent in `~/.config/chatgpt-mac-terminal-mcp/command-approvals.json`, with private directory/file permissions; no connector restart is required because the store is read on each execution.

Script content is classified as low, medium, or high risk. High-risk scripts require the additional `confirmHighRisk=true` acknowledgement on approval. Use `list_command_approvals` to inspect saved approvals and `revoke_command_approval` to revoke one by its approval ID. Approval is a user authorization boundary, not a sandbox: a script can still perform any operation its process account is permitted to perform. Inspect script contents before approving, especially scripts from repositories that execute generated or downloaded code.

### Asynchronous Collector's Vault verification

The `cv-verify` command is launched only through the dedicated no-argument allowlist entry. The MCP server starts a detached Node worker and returns immediately rather than waiting for the full test/build/E2E sequence. Use `start_cv_verify` to begin a run, `get_cv_verify_status` to poll it, and `get_cv_verify_result` to retrieve its final exit code and log. A second start is rejected while the previous worker is active. Run state and logs are stored under `~/.cache/chatgpt-mac-terminal-mcp/cv-verify` with private file permissions, so a dropped MCP request or server reconnection does not terminate the verification. The worker allows up to 60 minutes for the complete `cv-verify` command.

## Architecture

```text
ChatGPT conversation
       |
       v
ChatGPT custom MCP app / plugin connection
       |
       v
Secure MCP tunnel client
       |
       v
Local MCP server (stdio)
       |
       v
Configured repository (REPO)
```

The Command Center writes formatted execution output to a local log file so a second Terminal window can display it with `tail -f`. The log is opened without following a symlink, must be a regular file with one hard link owned by the MCP process user, and is restricted to mode `0600`. The log is local and is not part of this repository.

## Requirements

- macOS
- Node.js 24 or a currently supported Node.js LTS release
- npm
- Git
- A supported Secure MCP Tunnel client and account/connection
- A ChatGPT account/workspace that permits custom MCP server connections

## 1. Clone and build the MCP server

```bash
git clone https://github.com/josephpaulmckenzie/chatgpt-mac-terminal-mcp.git
cd chatgpt-mac-terminal-mcp
npm ci
npm run build
```

The compiled server entry point is `dist/server.js`.

## 2. Configure the repository scope

Set these environment variables in the local tunnel profile or in the wrapper that launches the MCP server. The server does **not** automatically load a `.env` file; `.env.example` documents the supported variables.

```text
REPO=/absolute/path/to/your/default/project
ALLOWED_REPOS=collectors-vault=/path/to/collectors-vault;mac-terminal-mcp=/path/to/chatgpt-mac-terminal-mcp
MCP_SERVER_NAME=mac-terminal
COMMAND_CENTER_LOG=/tmp/chatgpt-mac-terminal-command-center.log
ALLOWED_NPM_SCRIPTS=build,test,typecheck
```

- `REPO` is required and must be an absolute path to an existing directory. It is exposed to tools as the `default` repository.
- `ALLOWED_REPOS` optionally adds named repository roots using `alias=/absolute/path` entries separated by semicolons. Each alias is passed through the tools' `repository` parameter. Every configured path must exist when the server starts. Tools remain confined to the selected repository; paths outside it are rejected.
- `MCP_SERVER_NAME` is an optional server label.
- `COMMAND_CENTER_LOG` is an optional absolute path for the local dashboard log. It defaults to the system temporary directory.
- `ALLOWED_NPM_SCRIPTS` is a comma-separated allowlist for `run_npm_script`. Each requested script must also exist in the target repository's `package.json`. The default is `build,test,typecheck`; specify only scripts you have reviewed.

Review `src/server.ts` before use. In particular, verify the command allowlist, path validation, output limits, and timeouts match your security requirements.

## 3. Configure the tunnel client

Install the Secure MCP Tunnel client supplied for your account/platform. Configure a local tunnel profile that starts the compiled MCP server as a stdio process using Node.js and `dist/server.js`. The profile must pass the environment variables above to the MCP process.

Use the tunnel client's current documentation for profile syntax and startup options. Keep the profile local: do not publish it if it contains a tunnel identifier, credential, account-specific endpoint, or local filesystem path.

The original Mac setup used these local names:

- Tunnel profile: `collectors-vault-mac`
- Tunnel executable: `~/bin/tunnel-client`
- Original MCP source directory: `~/.local/share/collectors-vault-mcp`
- Node installed through `nvm`

Those are examples from one installation, not values that other users need to copy.

## 4. Store the tunnel credential in macOS Keychain

Do not put the tunnel API key in this repository, a shell script, a `.env` file, or a ChatGPT message. Store it in macOS Keychain using the service/account names required by your tunnel client configuration.

The original setup retrieved the credential at launch time with macOS `security find-generic-password`; the key itself was never written into the command or repository. Follow your tunnel provider's current instructions for creating the Keychain item and setting the expected environment variable.

## 5. Start the tunnel

Start the tunnel using the profile you configured. Keep the tunnel process running while ChatGPT uses the connection. The MCP process should receive `REPO`, `MCP_SERVER_NAME`, `COMMAND_CENTER_LOG`, and `ALLOWED_NPM_SCRIPTS` through its environment.

Never commit the real tunnel ID, API key, or profile YAML.

## 6. Connect the tunnel in ChatGPT

Custom MCP connections are managed through ChatGPT's Plugins experience. Availability and required workspace permissions vary by plan and organization.

1. Open ChatGPT on the web.
2. Open **Plugins**.
3. Select the **+** button, then choose **Add custom MCP server**.
4. Enter a name and optional description.
5. Under **Connection**, choose **Tunnel**. Select an available Secure MCP Tunnel or enter the tunnel ID provided by your tunnel setup.
6. Configure authentication as required by the connection.
7. Review the risk warning and select **I understand and want to continue**.
8. Select **Create as a plugin**, then review the discovered tools and metadata.
9. Install the resulting plugin.
10. Start a conversation, type **@**, select your plugin, and try a harmless read-only request.

Custom MCP access is subject to ChatGPT plan and workspace policy. For current requirements and administrator controls, see [OpenAI's custom MCP connection guide](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt).

Only connect a server you control. Review the tools and permissions before enabling the connection.

## 7. Enable the Command Center log viewer

The repository includes a reusable viewer script at `scripts/cv-command-center`. From the repository root, install it once:

    mkdir -p "$HOME/bin"
    install -m 755 scripts/cv-command-center "$HOME/bin/cv-command-center"

Configure the tunnel profile to pass this exact value to the MCP server:

    COMMAND_CENTER_LOG=/tmp/chatgpt-mac-terminal-command-center.log

Then open a second Terminal window and run:

    "$HOME/bin/cv-command-center"

The tunnel and viewer must use the same `COMMAND_CENTER_LOG` value. Set it explicitly; Node.js temporary-directory defaults on macOS may not be `/tmp`. See [docs/COMMAND-CENTER.md](docs/COMMAND-CENTER.md) for manual overrides and troubleshooting.

Leave the viewer window open. In the first Terminal window, keep the tunnel running. When ChatGPT invokes a tool, the second window displays the Command Center header, streamed output, and execution report.

To stop the viewer, press `Control-C` in the second window. This does not stop the tunnel.

## 8. Try it from ChatGPT

Examples:

- "Check my Git status."
- "Show me the latest commits."
- "Stage these specific files, commit them with this message, and push the current branch."
- "Find where the app handles authentication callbacks."
- "Run the test script."

The server tools accept an optional `repository` alias (defaulting to `default`). For example, select `collectors-vault` or `mac-terminal-mcp` when those aliases are configured in `ALLOWED_REPOS`. The server only runs npm scripts included in `ALLOWED_NPM_SCRIPTS` and present in the selected repository's `package.json`. The separate `run_command` tool supports only exact commands implemented in its allowlist. Natural-language requests do not bypass those restrictions. The exact `go test ./...` command is additionally restricted to the `cybermanmac` alias and runs with `mac-agent` as its working directory; it cannot be used to execute arbitrary Go commands or test another repository. Connector restart is available only as the exact `bash scripts/restart-mcp-connector.sh` command under the `chatgpt-mac-terminal-mcp` alias. The `verify` npm script runs the complete connector test suite, checks the compiled entry points, and safely restarts the configured MCP tunnel so the updated tool allowlist is loaded.

## Security checklist

Before using or sharing a connection:

- [ ] No API keys, tunnel credentials, tokens, private keys, or real `.env` files are committed.
- [ ] No account-specific tunnel IDs or local profile YAML are published.
- [ ] `REPO` points only to the intended project directory.
- [ ] File access rejects paths outside the repository.
- [ ] Shell commands are allowlisted and argument handling is reviewed.
- [ ] Git staging, commits, and pushes use dedicated confirmation-gated tools; pushes are non-force and limited to the configured upstream.
- [ ] File writes and deletions require one-use preflight tickets; repository-relative regular files only; sensitive paths and symlinks are rejected.
- [ ] npm scripts are limited by `ALLOWED_NPM_SCRIPTS`.
- [ ] Output limits and execution timeouts are enabled.
- [ ] Every exposed tool is understood and tested.
- [ ] The tunnel is authenticated and the ChatGPT connection is limited to the intended user/workspace.

## License

No license is currently included. Until a license is added, all rights are reserved by default.