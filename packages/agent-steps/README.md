# @outright/agent-steps

The execution adapter contract and the `codex` and `claude` harness adapters. It builds an agent CLI's command line and environment and normalizes its output. It never starts a process: the caller does.

```js
import { spawn } from "node:child_process";
import { buildExecutionEnvironment, buildExecutionLaunch } from "@outright/agent-steps";

const { executable, args, cwd } = buildExecutionLaunch({ worktreePath, run, sessionId });
spawn(executable, args, { cwd, env: buildExecutionEnvironment(run.provider) });
```

Pass `cwd` to `spawn`. The launch uses `worktreePath` or `conversation.worktreePath` and makes relative paths absolute against your process's directory. A fresh Codex launch requires a worktree path and also passes it as `-C`. Without a worktree path, Claude and resumed Codex inherit your process's working directory.

On Windows, use an executable that `spawn` can start directly without a shell, such as a native `codex.exe` on `PATH` or its absolute path in place of `executable`. A `.cmd` shim requires a shell.

Create every adapter you register with `defineAdapter`. `createExecutionAdapterRegistry` takes one copy of each adapter's declared environment at registration and uses it to filter and build launch environments.
