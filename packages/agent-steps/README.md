# @outright/agent-steps

The execution adapter contract and the `codex` and `claude` harness adapters. It builds an agent CLI's command line and environment and normalizes its output. It never starts a process: the caller does.

```js
import { spawn } from "node:child_process";
import { buildExecutionEnvironment, buildExecutionLaunch } from "@outright/agent-steps";

const { executable, args, cwd } = buildExecutionLaunch({ worktreePath, run, sessionId });
spawn(executable, args, { cwd, env: buildExecutionEnvironment(run.provider) });
```

Always pass `cwd` to `spawn`. Only a fresh Codex launch names the worktree in its arguments; a Claude launch or a resumed Codex session works in the directory it is spawned in. `cwd` is the `worktreePath` you gave, or `conversation.worktreePath`; a relative path is resolved against your process's directory first. When you give neither, the result has no `cwd` and the CLI would work in your own process's directory.

Create every adapter you register with `defineAdapter`. `createExecutionAdapterRegistry` refuses one that could still change, because it reads the credential variables to remove from harness environments once.
