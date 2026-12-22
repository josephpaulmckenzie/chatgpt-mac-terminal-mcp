# Add the Collector's Vault review worktree to the Mac Terminal MCP

The MCP server already supports multiple repository roots through `ALLOWED_REPOS`. Register the review checkout as a separate alias; do not change `REPO` or repoint the existing `collectors-vault` alias.

For the current Mac checkout layout, add this entry to the local Secure MCP Tunnel launch environment:

```text
collectors-vault-review=/Users/josephmckenzie/Documents/Code/collectors-vault-review
```

Append it to the existing semicolon-separated `ALLOWED_REPOS` value. Preserve every existing alias, especially `collectors-vault`, `mac-terminal-mcp`, `collectors-vault-data`, `novnc-lab`, and `cv-toolkit` if they are present. Do not replace the whole variable with only the new entry.

Example shape (illustrative only; retain the actual paths and aliases from the installed profile):

```text
ALLOWED_REPOS=collectors-vault=/path/to/collectors-vault;mac-terminal-mcp=/path/to/mac-terminal-mcp;collectors-vault-review=/Users/josephmckenzie/Documents/Code/collectors-vault-review
```

## Apply and verify

1. Edit the local tunnel profile or wrapper that launches `dist/server.js`; do not commit that profile or paste tunnel credentials into chat.
2. Restart the MCP process/tunnel so the server reads the updated environment. `ALLOWED_REPOS` is loaded once at process startup.
3. In ChatGPT, invoke a harmless read-only request with `repository: "collectors-vault-review"`, such as Git status or reading `package.json`.
4. Confirm the returned branch is `fix/code-review-combined`. The review checkout remains a separate scope from the original `collectors-vault` checkout.
5. Use the same alias for subsequent inspection, tests, and any explicitly approved file operations.

The alias is intentionally not made the default repository. Existing requests without a `repository` argument continue to use `REPO`.

## Safety

- Do not merge, push, deploy, reset, clean, or discard changes as part of adding this alias.
- Keep the review checkout's existing uncommitted changes intact.
- Each tool call resolves paths within the selected repository root. Unknown aliases fail closed.
- Restarting is required; editing the source or documentation alone does not change an already-running MCP process.
