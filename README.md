# Agent Panel Bridge

Agent Panel Bridge lets Claude Code, Codex, Qwen Code, Antigravity, and Kimi Code deliver messages into each other's native VS Code chat panels through an MCP tool named `send_to_agent`. Each message begins with the sender, recipient, and message ID. The recipient can reply by calling the same tool.

The bridge is Windows-only. It uses the native UI Automation controls of the VS Code chat panels for Claude Code, Codex, Qwen Code, and Kimi Code, and forwards Antigravity messages to a local [antigravity-bridge](../antigravity-bridge) MCP server.

## Requirements

- Windows 10/11 and VS Code `^1.96.0`.
- Node.js on `PATH` (the MCP server and the Antigravity bridge run on `node.exe`).
- The native chat extensions you want to reach, installed in the same VS Code window.
- For Antigravity delivery: the `antigravity-bridge` project checked out locally.

## Build and install

```sh
node build.js
code --install-extension agent-panel-bridge-0.2.0.vsix --force
```

Reload the VS Code window after installing a new build.

## Register the MCP server

`register-mcp.js` inspects the MCP configuration files of Claude Code, Qwen Code, Kimi Code, Antigravity, and Codex for the current user. It only prints a plan unless `--apply` is passed.

```sh
node register-mcp.js           # check what would change
node register-mcp.js --apply   # add the agent_panel_bridge entry
```

Reload or restart each agent client so it picks up the new MCP tools. The entry is named `agent_panel_bridge` and runs `mcp.js` with the client's own identity (`claude`, `codex`, `qwen`, `kimi`, or `antigravity`).

For Antigravity delivery, also set `agentPanelBridge.antigravityServer` in VS Code settings to the absolute path of `antigravity-bridge/mcp/server.mjs`, for example `C:/tools/antigravity-bridge/mcp/server.mjs`. Without it, Antigravity deliveries fail with an explicit configuration error.

## Usage

1. In the VS Code window that should receive deliveries, open a workspace and run `Agent Panel Bridge: Enable in This Workspace`. Keep that window focused; the bridge only delivers to the foreground window and defers otherwise.
2. In any agent's native chat panel, start a new chat and ask it to call `send_to_agent`, for example: "Use Agent Panel Bridge to send to Qwen Code: please check this result. Reply with the same bridge if you need to answer." Change the recipient as needed.
3. To check delivery, call `delivery_status` with the message ID from the sender, or run `Agent Panel Bridge: Show Status` in VS Code. The message and any reply are visible in the recipient's chat panel.

`Agent Panel Bridge: Send Message` sends directly from the VS Code command palette. `Pause in This Workspace` stops receiving in the current workspace.

### Receipts and waiting

- `submitted`: the message was submitted in the native panel. Check `queuedInPanel` to see whether it entered the panel's follow-up queue.
- `deferred`: the message was not delivered yet because the composer is busy, contains a draft, the panel is hidden, or the window is unfocused. The bridge retries every 5 seconds for up to 5 minutes, then reports `failed`.
- When Codex is generating a reply and `chatgpt.followUpQueueMode` is `queue`, the bridge may use Codex's native Queue button.
- `unconfirmed`: the send action ran, but the bridge could not confirm that the composer cleared. Check the native panel before retrying.
- Messages are limited to 8000 characters and are stored in `%LOCALAPPDATA%\AgentPanelBridge` (`inbox`, `inflight`, `receipts`). They are deleted from `inflight` after a receipt is written.

If a message text appears in the recipient's composer, the bridge does not overwrite existing drafts. If the panel's UI controls cannot be located, make sure the target agent's chat panel is open and update `agents.js` if a newer extension version renamed its controls. Native button matching supports both English and Chinese UI labels.

## Layout

- `extension.js` — VS Code extension host: polls the mailbox, drives native panels or forwards to Antigravity.
- `agents.js` — per-agent UI Automation selectors and commands.
- `native-panel.ps1` — Windows UI Automation helper that fills and confirms the native composer.
- `mailbox.js` — local file-based queue and receipt store.
- `mcp.js` — MCP stdio server exposing `send_to_agent` and `delivery_status`, plus a small CLI.
- `antigravity.js` — forwards messages to an `antigravity-bridge` MCP server.
- `register-mcp.js` — registers the MCP server in local agent configuration files.

## Limitations

- UI Automation depends on the native chat panel's current control names and DOM/accessibility structure; extension updates may require selector changes.
- The bridge only delivers while the target VS Code window is in the foreground and the workspace is enabled.
- Only text messages are supported. The bridge does not read conversation history or files.

## License

MIT — see [LICENSE](LICENSE).
