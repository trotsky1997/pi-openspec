# pi-openspec

[OpenSpec](https://github.com/Fission-AI/OpenSpec) spec-driven development for [pi](https://github.com/mariozechner/pi-coding-agent): wraps the `@fission-ai/openspec` CLI as state-machine tools, adds path protection for the `openspec/` tree, and runs a recap/recall/notice loop so a long-horizon agent does not lose the thread across compaction or sessions.

Distills [openspec-agent-sdd](https://github.com/trotsky1997/openspec-agent-sdd) into code — the SKILL.md prompt discipline becomes extension-enforced constraints.

## Install

```bash
pi install git:github.com/trotsky1997/pi-openspec
```

Requires the OpenSpec CLI (not bundled — same model as pi-cua-stack wrapping ocu/obu):

```bash
npm install -g @fission-ai/openspec@latest   # Node >= 20.19.0
```

Then in any project:

```bash
openspec init --tools none    # or: all | comma-list (cursor,claude,...)
```

Restart pi. Five tools register: `openspec_status`, `openspec_instructions`, `openspec_validate`, `openspec_archive`, `openspec_tasks`.

## What it does

### Tools (the JSON state machine)

| Tool | Maps to | Purpose |
|---|---|---|
| `openspec_status` | `status --json` | Read artifact state (ready/blocked/done) + applyRequires |
| `openspec_instructions` | `instructions <a> --json` | Get next-artifact contract (deps + template + output); pre-reads dependencies |
| `openspec_validate` | `validate --strict --json` | Strict validation oracle; structured machine-actionable errors |
| `openspec_archive` | `archive <n> -y` | Close the loop; merges deltas into specs + bridges to OKF memory |
| `openspec_tasks` | `instructions apply --json` | `tasks.md` as the disk-authoritative task backend (list/toggle/clear) |

`openspec_tasks` is the deepest hook: `tasks.md` checkboxes parse to `{tasks:[{id,description,done}], progress:{total,complete,remaining}}` — progress is recomputed from disk every call, so it survives compaction with zero in-memory state.

### Events (recap / recall / notice / protection)

- **Recap** (`before_agent_start`, each turn): re-reads `openspec status` from disk and injects a compact `{message, display:false}`. The agent never relies on memory for progress.
- **Recall** (`session_start`): reconstructs the active-change pointer from `appendEntry` entries via `getBranch()`; auto-selects if a single change is active.
- **Notice** (`tool_result`): appends a transition delta to the tool result that caused it — "what just changed because of what I did". Zero extra round-trips, never touches the prefix cache.
- **Path protection** (`tool_call`): blocks direct writes to `openspec/specs/` (archive product) and `openspec/changes/archive/` (read-only history). Deltas must go through `changes/<n>/specs/` and `archive`.

### Token efficiency & cache affinity

All injections are tuned for prefix-cache friendliness:

| Layer | Frequency | ~tok | Cache impact |
|---|---|---|---|
| `promptSnippet` ×5 | each turn | 74 | stable system prefix |
| `promptGuidelines` ×5 | each turn (when active) | 132 | stable system prefix |
| recap `message` | each turn | 11-14 | tail only (necessary) |
| guard `message` (no active change) | each turn (only when no change) | ~30 | tail only |
| notice `tool_result` | only on state change | 18 | mid-conversation, zero prefix impact |

**Nothing touches the stable system-prompt prefix.** The guard was deliberately moved from `systemPrompt` to a tail `message` to avoid breaking the system-prompt cache. Tool outputs (instructions/tasks/notice) land mid-conversation and never touch the prefix.

## Architecture

```
Path protection    tool_call (specs/ + archive/ read-only)
State machine      5 registerTool (read / transition / validate / archive / tasks)
recap/recall       before_agent_start + session_start + turn_end (appendEntry)
notice             tool_result (transition delta, scoped to the triggering call)
OKF bridge         archive -> mem_put decisions/openspec-<change>
```

## Windows note

On Windows, `openspec` is an npm shim (POSIX sh). The extension routes through `cmd /c openspec` so `pi.exec` (which spawns without a shell) can invoke it. `git` and other real binaries are unaffected.

## License

MIT
