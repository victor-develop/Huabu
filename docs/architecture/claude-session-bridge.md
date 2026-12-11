# Claude Session Bridge

## Overview

The Claude session bridge attaches a Huabu Space chat to a Claude Code session that is **already running** in the Claude desktop app (Code tab). The user keeps talking to the same session, with its context, working directory, tools, and permissions, from the Huabu chat box instead of the Claude window.

This differs from the Claude ACP harness in Agentlet, which starts a new agent process per thread. A live session cannot be resumed by a second process without two writers on one transcript, so the bridge never runs the session itself. It delivers each chat message to the live session as a cross-session message and reads the answer back from the session transcript.

The bridge is the workspace package [`packages/claude-bridge`](../../packages/claude-bridge/) (`@huabu/claude-bridge`). It needs no server, web, or Agentlet changes: Huabu sees it as an ordinary Custom command Agent Profile (see [agent-profiles.md](./agent-profiles.md)), and it reaches the Space through the existing reachback surface (see [agent-reachback.md](./agent-reachback.md)).

## Data flow

```text
Claude session ── /huabu claude ──> attach ──> Profile + Space + create-only Agent Node
                                       └────> threads/<threadId>.json (thread -> session)

Huabu chat box ─ session/prompt ─> bridge `acp` (stdio, spawned by Agentlet)
   bridge ── turns/<turnId>.md ; `claude -p … --tools SendMessage` ──> uds:<session socket>
   bridge <── tail ~/.claude/projects/*/<cliSessionId>.jsonl <── live session works
Huabu chat box <─ session/update (text, thoughts, tool calls) ; stopReason on end of turn

Claude session ── shim `rfs` / `exec` ──> /api/rfs/<canvasId> (token fetched in memory)
```

## Attach

`huabu-claude-bridge attach` runs inside the Claude session, normally through the `/huabu` skill.

1. Identify the session from `CLAUDE_CODE_HOST_SESSION_ID` / `CLAUDE_CODE_SESSION_ID`, or look up `--session <id>` in `~/.claude/sessions/<pid>.json`. A registry entry is used only when its pid is alive and its socket path matches `/^\/[A-Za-z0-9._\/-]+$/`.
2. Health-check the Huabu server at `--origin`, `HUABU_ORIGIN`, or `http://127.0.0.1:3001`. With `--start` a missing server is built if needed (`pnpm build:web`) and started detached with `node scripts/start-web.mjs`, logging to `logs/huabu-server.log`. Without `--start` the command prints what to run and exits 2.
3. Ensure the bridge Agent Profile exists on the local built-in device: alias `Claude Desktop session`, launch `{ kind: 'acp-command', command: "'<bridge home>/bin/huabu-claude-bridge' acp" }` when the shim is installed, otherwise `"'<node>' '<dist/cli.js>' acp"`. Paths are absolute and single-quoted; this is the only shell string the bridge produces. A Profile recipe is snapshotted on each thread, so the stable shim path is what lets `pnpm claude:install` repair existing Agent Nodes after the Node.js binary or the checkout moves.
4. Fetch the connection token from `POST /api/acp/connection-credentials`, then pick the Space: `--space <canvasId>`, or a new Space titled `Claude · <session title>`. The token comes first so that a server that refuses it does not leave an empty Space behind. When Huabu has no Home folder yet, `attach` sets it (`PUT /api/workspace`, local servers only) to `--home <dir>` or, by default, to the session's cwd when that is empty or already a Home folder, otherwise to a `Huabu` folder inside it: Huabu treats every folder in its Home folder as a Space and migrates what it finds, so a directory with other content is never handed over as it is. A Home folder that is set is never changed; exit code 2 when no safe folder exists or the server refuses.
5. Create a create-only Agent Node with `POST /api/rfs/:canvasId/agent` and `X-Huabu-Agent-Start: false`, using that token. The session's working directory becomes the node's `workingDirPath`.
6. Write the binding and print `<origin>/canvas/<canvasId>?node=<nodeId>`. A session already bound to that Space reuses its node, and without `--space` a session that already has a binding on this origin reuses that Space instead of creating another one. Reuse does not check that the node still exists on the canvas; `--new` creates a fresh node in the same Space.

A server that answers with 401 or 403 (Basic Auth, desktop launch token) counts as running: `attach` exits 2 and never starts a second server on that port.

`status` lists bindings, whether each session is live, and server reachability. `detach` removes bindings; it never deletes canvas nodes.

## Bridge home

```text
~/.huabu/claude-bridge/            # HUABU_CLAUDE_BRIDGE_HOME; directories 0700, files 0600
  bin/huabu-claude-bridge          # shim written by `pnpm claude:install` (0755)
  threads/<threadId>.json          # { version, threadId, canvasId, nodeId, origin, hostSessionId, cliSessionId, cwd, title, createdAt }
  turns/<turnId>.md                # full text of each relayed chat message
  workspace/                       # working directory of the bridge Profile
  logs/bridge.log                  # ACP bridge log
  logs/huabu-server.log            # server started by `attach --start`
```

Thread ids are validated against `/^[A-Za-z0-9][A-Za-z0-9._:-]{0,200}$/` before they are used in a path. The connection token is never written here.

## ACP agent

`huabu-claude-bridge acp` is the command Agentlet spawns. It speaks newline-delimited JSON-RPC on stdio and writes nothing else to stdout.

| Method                                          | Behavior                                                                                                                                                                                                             |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `initialize`                                    | Protocol version 1. Advertises `loadSession` and session resume, so a respawn after Agentlet's idle timeout rebinds instead of replaying the stored history into the session.                                        |
| `session/new`, `session/load`, `session/resume` | Resolve the binding from `HUABU_THREAD_ID`, falling back to `HUABU_CLAUDE_SESSION`. Return `claude:<hostSessionId or cliSessionId>:<threadId>`. Idempotent; no history replay. An unbound thread gets a clear error. |
| `session/prompt`                                | Relay one turn and stream the answer (below). One prompt at a time per session.                                                                                                                                      |
| `session/cancel`                                | Stop tailing and answer `cancelled`; a relay still in flight is killed. The Claude session itself keeps running; the bridge says so in a final message chunk.                                                        |

### One turn

1. Flatten the prompt blocks to text. Resources become their URI or text; images are replaced by a note that they are not forwarded. The history block Huabu prepends when it thinks the agent lost its session is dropped: the live session has its own context.
2. Write the full text to `turns/<turnId>.md` (`turnId` is 8 random hex characters).
3. Re-resolve the live session: pid, socket, CLI session id, and transcript path change whenever the desktop app restarts the process. If no live process exists or the delivery definitely failed (step 6), and the host session id is known, open `claude://claude.ai/epitaxy/<hostSessionId>`, wait, look for the turn marker in the transcript once more, and only then retry once. An attempt that may have sent the message (timeout, a non-zero exit of a relay process that started, output that proves neither a send nor a rejection) is never retried; the bridge looks for the turn marker in the transcript instead, so a message is not delivered twice. A relay process that cannot be started (`claude` not on `PATH`, wrong `HUABU_BRIDGE_CLAUDE`) fails the turn at once, without a wake or a retry.
4. Record the transcript size as the start offset. It is taken once per transcript file, so the check before a retry and the tail in step 7 still see a first note that landed late.
5. Relay a short note with `claude -p --model haiku --output-format stream-json --verbose --strict-mcp-config --no-session-persistence -n "huabu relay" --settings '{"disableAllHooks":true}' --permission-mode <mode> --tools SendMessage`. The prompt goes on stdin and asks for one `SendMessage` to `uds:<socket>`. The note carries `[Huabu turn <turnId>]`, the path of the turn file, and the user request itself when it is at most 600 characters and has no angle brackets, so delivery never depends on a model reproducing long text. ASCII angle brackets in the note are replaced with fullwidth ones, which is why text containing them is left to the turn file. The note does not claim the user wrote the message (see Limits). A request that starts with a slash command is flagged as a request, since peer messages cannot run it.
6. Judge the delivery from the event stream of the relay process, not from what the relay model says. Delivered means the stream shows `SendMessage` calls addressed to `uds:<socket>` only, and the tool result of one of them reports success; this holds even when the process fails afterwards. A call whose tool result is an error or reports `success: false` is a definite failure, as is a `FAILED <reason>` line with no call at all. A call to any other address fails the turn and is never retried. Everything else is unconfirmed and settled by the transcript (step 3).
7. Tail the transcript from the start offset. The anchor is the peer `user` line, or the `queued_command` attachment when the session was mid-turn, whose body contains the turn marker. Lines before the anchor and sidechain lines are ignored. A `queue-operation` / `enqueue` line with the marker means a busy session accepted the note; from then on, and while the session's registry status is `busy`, the anchor timeout does not apply.
8. Map later lines to `session/update`: assistant text to `agent_message_chunk`, thinking to `agent_thought_chunk`, `tool_use` to `tool_call`, `tool_result` to `tool_call_update` (text truncated to 4000 characters).
9. An assistant text or tool line whose `stop_reason` is neither `tool_use`, `pause_turn`, nor null is a candidate end. Every block line of one message carries the same `stop_reason`, and a Stop hook can send the session back to work after `end_turn` (an `isMeta` user line follows), so the candidate is confirmed by a `stop_hook_summary` system line, by the next human or peer turn starting, or by `HUABU_BRIDGE_END_SETTLE` seconds of silence, and withdrawn when a later assistant line shows that the session kept working. An `isMeta` user line or a tool result after the candidate does not withdraw it; it extends the wait to six settle periods, so a meta line with nothing after it cannot hold the turn open until the turn timeout. An interrupt in the desktop app ends the turn as `cancelled`.

The relay's `--permission-mode` must equal the target session's current mode or the session holds the message. The bridge uses `HUABU_BRIDGE_PERMISSION_MODE`, else the last `permissionMode` in the target transcript, else `auto`. A turn with no anchor inside the anchor timeout, on a session that is not busy, fails with a message that names this cause.

## Canvas access from the session

The Claude session's shell has no `HUABU_RFS_*` variables, because Agentlet injects them into the bridge process, not into the session. The shim closes the gap:

- `huabu-claude-bridge exec -- <command...>` resolves the binding of the current session (`--thread` disambiguates), fetches the connection token from the loopback server, and runs the command with `HUABU_RFS_URL`, `HUABU_RFS_TOKEN`, `HUABU_THREAD_ID`, and `HUABU_RFS_ENTRY` (the built RFS CLI) set. The command is spawned from an argument array without a shell, and the token exists only in that child's environment.
- `huabu-claude-bridge rfs <args...>` is `exec` of the RFS CLI in [`packages/client-runtime`](../../packages/client-runtime/src/rfs-cli.ts).

The first prompt of a thread carries Huabu's external-agent preamble. It stays in the turn file, and the relayed note tells the session to use the shim instead of the variables the preamble mentions.

## Skill and installation

`pnpm claude:install` runs [`scripts/install-claude-skill.mjs`](../../scripts/install-claude-skill.mjs). It builds `@huabu/claude-bridge` and `@huabu/client-runtime` when their `dist` is missing, writes the shim, and symlinks [`integrations/claude-desktop/skills/huabu`](../../integrations/claude-desktop/skills/huabu/) to `~/.claude/skills/huabu`. It refuses to replace a skill directory that is not a symlink, a symlink to something that is not a Huabu skill (unless `--force`), or a shim it did not write. `pnpm claude:install --uninstall` removes the symlink and the shim and keeps bindings and logs.

The skill gives the session three things: the `/huabu claude | space <canvasId> | status | detach` commands, the rules for `[Huabu turn ...]` messages, and the shim commands for canvas access.

## Limits

- **The sender is not verified.** Huabu lets any holder of the RFS token post a turn to an Agent thread (`POST /api/rfs/:canvasId/agent/:threadId/prompt`), and in local mode every agent on the instance holds that token. A bridged turn can therefore come from another agent on the canvas, possibly steered by content it read, and it is relayed with the target session's own permission mode, `bypassPermissions` included. The note and the skill tell the session that the sender is unverified and that destructive actions need confirmation in the desktop app; that is guidance to the model, not an enforced boundary. Do not attach a session that runs without permission prompts to a Space where you run agents you do not trust.
- **The relay hop is a model call.** The note, including up to 600 characters of the request, is part of the prompt of the relay model, which holds the `SendMessage` tool and runs with the target session's permission mode. Text in a turn can therefore try to steer it. The bridge checks the tool calls in the relay's event stream, so a relay that addresses another session, sends nothing, or misreports the outcome is not shown as delivered and is never retried. This is detection after the fact: a message the relay sent to another local session has already been sent. A relay that rewords the note is only recorded in `bridge.log`; the turn file keeps the exact text. The same caution as above applies to Spaces with agents you do not trust.
- **Peer-message semantics.** A relayed turn reaches the session as a cross-session message, not as typed user input. It cannot run slash commands, grants no permissions, and cannot approve a pending prompt.
- **Latency and cost.** Each message costs one small Haiku call and about 8 seconds before the session sees it.
- **Block-level streaming.** The transcript has one content block per line, so text arrives a block at a time, not token by token.
- **Permission prompts stay in the Claude app.** Huabu shows no permission card for the bridged session. A session that is not in a bypass mode waits for approval in the desktop app while the browser turn stays open.
- **Waking is macOS only.** The `claude://` link that wakes a suspended desktop session is opened with `open`. On other platforms the turn fails with a message to open the session in the Claude app.
- **Same machine only.** The bridge reads `~/.claude` and connects to a Unix socket owned by the same user as the Huabu server and its built-in Agentlet.
- **No earlier history.** The Huabu chat shows only turns sent after attaching.
- **Cancel does not interrupt.** `session/cancel` ends the Huabu turn; the Claude session finishes its work.
- **Global connection token.** In local identity mode the token used by `exec` and `rfs` is the instance-wide machine credential, not scoped to one Space or thread. See [deployment-security.md](./deployment-security.md).
- **End of turn is inferred** from `stop_reason`, with up to `HUABU_BRIDGE_END_SETTLE` seconds of extra wait when the session has no Stop hook (six times that after Stop hook feedback that no assistant output follows). Work the session resumes later on its own, for example after a background task notification, is not shown in Huabu.
- **Output is attributed by time, not by turn.** Everything the session writes between the anchor and the end of turn is shown, so input typed into the desktop app during a bridged turn, or two threads attached to the same session prompting at once, can show the same reply in more than one place.
- **A transcript change mid-turn is not followed.** The transcript path is resolved once per turn. If the desktop app restarts the session process during a turn and that moves the session to a new transcript file, the bridge keeps tailing the old one until the turn timeout.
- **Turn files are kept for 14 days**, then removed when the next message is relayed. `bridge.log` is rotated to `bridge.log.1` at 5 MB.

## Environment variables

| Variable                       | Default                    | Purpose                                                                                                                                                                                                                      |
| ------------------------------ | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `HUABU_CLAUDE_BRIDGE_HOME`     | `~/.huabu/claude-bridge`   | Bridge home directory.                                                                                                                                                                                                       |
| `HUABU_ORIGIN`                 | `http://127.0.0.1:3001`    | Huabu server used by `attach` and `status`. `exec` and `rfs` use the origin stored in the binding.                                                                                                                           |
| `HUABU_THREAD_ID`              | set by Agentlet            | Thread whose binding the ACP bridge serves.                                                                                                                                                                                  |
| `HUABU_CLAUDE_SESSION`         | unset                      | Fallback target session (`local_...` or CLI session id) when no binding exists.                                                                                                                                              |
| `HUABU_BRIDGE_PERMISSION_MODE` | from the target transcript | Forces the relay's `--permission-mode`.                                                                                                                                                                                      |
| `HUABU_BRIDGE_RELAY_MODEL`     | `haiku`                    | Model of the relay call.                                                                                                                                                                                                     |
| `HUABU_BRIDGE_CLAUDE`          | `claude`                   | Claude Code executable used for the relay.                                                                                                                                                                                   |
| `HUABU_BRIDGE_RELAY_TIMEOUT`   | `120`                      | Seconds before a relay call is abandoned.                                                                                                                                                                                    |
| `HUABU_BRIDGE_ANCHOR_TIMEOUT`  | `90`                       | Seconds to wait for the relayed message to appear in the transcript.                                                                                                                                                         |
| `HUABU_BRIDGE_TURN_TIMEOUT`    | `3600`                     | Seconds before a turn ends with an explanatory message.                                                                                                                                                                      |
| `HUABU_BRIDGE_WAKE`            | `background`               | How a suspended desktop session is woken: `background` (the Claude app comes forward for a moment, then the app you were in gets focus back, with a toast before and after), `foreground` (Claude stays in front), or `off`. |
| `HUABU_BRIDGE_WAKE_WAIT`       | `10`                       | Seconds to wait after waking a suspended desktop session.                                                                                                                                                                    |
| `HUABU_BRIDGE_END_SETTLE`      | `10`                       | Seconds of silence that confirm the end of a turn without a Stop hook summary.                                                                                                                                               |
| `HUABU_BRIDGE_LOG_LEVEL`       | `info`                     | `debug`, `info`, `warn`, or `error`. Message bodies and tokens are never logged.                                                                                                                                             |
| `CLAUDE_CONFIG_DIR`            | `~/.claude`                | Claude directory holding `sessions/`, `projects/`, and `skills/`.                                                                                                                                                            |
| `CLAUDE_CODE_HOST_SESSION_ID`  | set by the Claude app      | Identifies the current desktop session for `attach`, `exec`, and `rfs`.                                                                                                                                                      |
| `CLAUDE_CODE_SESSION_ID`       | set by Claude Code         | CLI session id, used when no host session id exists.                                                                                                                                                                         |

## Code entry points

| File/dir                                                                                                       | Responsibility                                                                   |
| -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| [`packages/claude-bridge/src/cli.ts`](../../packages/claude-bridge/src/cli.ts)                                 | Commander dispatcher for `acp`, `attach`, `status`, `detach`, `exec`, and `rfs`. |
| [`packages/claude-bridge/src/acp/server.ts`](../../packages/claude-bridge/src/acp/server.ts)                   | ACP stdio agent: handshake, session binding, prompt turn, cancel.                |
| [`packages/claude-bridge/src/claude/sessions.ts`](../../packages/claude-bridge/src/claude/sessions.ts)         | Live-session registry lookup, transcript path, and permission mode.              |
| [`packages/claude-bridge/src/claude/relay.ts`](../../packages/claude-bridge/src/claude/relay.ts)               | Turn note and relay prompt, `claude -p` spawn, delivery check, wake and retry.   |
| [`packages/claude-bridge/src/claude/transcript.ts`](../../packages/claude-bridge/src/claude/transcript.ts)     | Incremental transcript tailer, anchor detection, event mapping, end of turn.     |
| [`packages/claude-bridge/src/huabu/client.ts`](../../packages/claude-bridge/src/huabu/client.ts)               | HTTP client for health, credentials, Profiles, Spaces, and RFS agent creation.   |
| [`packages/claude-bridge/src/commands/`](../../packages/claude-bridge/src/commands/)                           | `attach`, `status`, `detach`, and the `exec` / `rfs` wrappers.                   |
| [`packages/claude-bridge/src/registry.ts`](../../packages/claude-bridge/src/registry.ts)                       | Thread bindings and turn files with owner-only permissions.                      |
| [`packages/claude-bridge/src/paths.ts`](../../packages/claude-bridge/src/paths.ts)                             | Bridge home layout, id validation, and repository artifact paths.                |
| [`integrations/claude-desktop/skills/huabu/SKILL.md`](../../integrations/claude-desktop/skills/huabu/SKILL.md) | The `/huabu` skill loaded into the Claude session.                               |
| [`scripts/install-claude-skill.mjs`](../../scripts/install-claude-skill.mjs)                                   | Shim and skill-symlink installer behind `pnpm claude:install`.                   |
