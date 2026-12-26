# @outright/agent-steps

The execution adapter contract and the `codex` and `claude` harness adapters. It builds an agent CLI's command line and environment and normalizes its output. It never starts a process: the caller does.

```js
import { spawn } from "node:child_process";
import { buildExecutionEnvironment, buildExecutionLaunch } from "@outright/agent-steps";

const { executable, args, cwd } = buildExecutionLaunch({ worktreePath, run, sessionId });
const child = spawn(executable, args, {
  cwd,
  env: buildExecutionEnvironment(run.provider),
  stdio: ["ignore", "inherit", "inherit"],
});
```

Close standard input as shown: Codex reads a standard input that is not a terminal to its end before it starts, so an open pipe makes it wait forever. To handle the output yourself, use `"pipe"` for it and keep reading, because a full pipe stalls the CLI.

Pass `cwd` to `spawn`. The launch uses `worktreePath` or `conversation.worktreePath` and makes relative paths absolute against your process's directory. On macOS and Linux it resolves a path that contains `..` through the file system, links included, and throws when the folder does not exist. A fresh Codex launch requires a worktree path and also passes it as `-C`. Without a worktree path, Claude and resumed Codex inherit your process's working directory.

On Windows, use an executable that `spawn` can start directly without a shell, such as a native `codex.exe` on `PATH` or its absolute path in place of `executable`. A `.cmd` shim requires a shell.

Create every adapter you register with `defineAdapter`. `createExecutionAdapterRegistry` accepts only the objects that function returned, not copies or hand-built ones, and they cannot be changed afterwards. Only a `direct-provider` adapter receives the `OUTRIGHT_*` variables it declares; a harness never does. No launch environment inherits an `OUTRIGHT_*` variable, in any letter case.
