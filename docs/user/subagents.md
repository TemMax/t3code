# Subagents and delegation

T3 Code supports running parallel agents—either spawned natively by a provider or delegated through T3 Code's orchestration tools—so a parent thread can split up research, implementation, or reviews across models, worktrees, or machines.

## Two kinds of subagents

| Type                         | How it starts                                                                                                                                                        | Interactive?                                | Where approvals go                                       |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | -------------------------------------------------------- |
| **T3-delegated subagent**    | Agent calls `delegate_task` (supports choosing another provider/model, an isolated git worktree, or a [linked machine](./remote-access.md#link-another-environment)) | Yes—has its own composer                    | In the child thread (and surfaced via parent)            |
| **Provider-native subagent** | Spawned internally by Claude, Codex, Grok Build, Antigravity, fx, or Pi                                                                                              | Read-only—message the parent thread instead | Bubbles up to the parent thread with the subagent's name |

> Tip: Type `@` and part of a model name (such as `@opus` or `@opus:opencode`) in your prompt to tell the agent which model to delegate to without changing the current thread's model.

## Follow and manage subagents

- **Inspect**: Click a subagent card in the conversation or open **Agents** in the thread to view its timeline.
- **Side panel vs. main view**: On web and desktop, subagents open as a tab in the right panel by default (`Cmd`/`Ctrl`-click or middle-click opens in the main view). Change the default in **Settings → Chat → Open subagents and side chats in**.
- **Stopping & archiving**: Pressing **Stop** on a parent thread also stops its delegated subagents. Wait for or cancel active delegated tasks before archiving the parent thread.
- **Permissions**: A delegated subagent can never exceed its parent thread's [permission mode](./permission-modes.md).
- **PR watching**: Subagents cannot watch pull requests—the parent thread watches PRs instead.
- **Linked machines**: Delegating to a linked machine runs a regular thread on that host and wakes the parent when done; you can watch it live (read-only) without pairing directly ([Read a linked machine's threads](./remote-access.md#read-a-linked-machines-threads)).

## Choose who the agent delegates to

Pick an option under the composer. It applies to the thread and takes effect with your next message. Messages you already sent keep the option they were sent with, even while they wait in the queue.

- **Auto** (default): the agent decides when to delegate and to which model.
- **Solo**: the agent works alone. T3 Code refuses its delegated tasks and follow-ups to earlier ones. New threads you ask for still work.
- **A team**: the agent leads, and delegates by role to the models you saved for the team.

Create teams on web or desktop in **Settings → Agent Teams**. Each member has a role, a model with its options, and optionally a permission mode and instructions. A team can also name a lead model, which the composer selects when you pick the team; you can still change it.

In a thread with a team:

- A member always runs on its saved model and options. The agent cannot change them, so an `@model` mention does not override the team. The member's permissions are the narrowest of its own, the thread's, and what the agent asked for.
- A role the team lacks, a deleted team, or an unavailable model is refused. T3 Code never substitutes another model.
- The agent's later messages to a member are held to the same model, options and permissions, whether the member is still working or done. If the member's thread was switched to something else, they are refused.
- A member you message directly keeps its role in its own team. A subagent started on **Auto** or by another team joins the current team only when the agent itself sends it work. Until then it gets no member instructions, can change model, and does not count toward a **Required** role.
- No agent can switch the model or options of a member's thread while the member has unfinished or queued work. You still can, in the member's own composer.
- Only the member sees its instructions. People watching through a guest link do not.
- The agent is told to use every **Required** member for each message you send, and the others when useful. If the work ends without a required member finishing its part, the conversation shows an **Agent team incomplete** warning. Nothing restarts on its own: check the answer, or ask for the missing role.

Good to know:

- Work in progress keeps the team it started with. If you change or edit the team meanwhile, results that come back to the agent still use the old one. After a switch to Solo, a member already at work finishes, but the agent cannot queue more for it.
- A fork or side chat starts on **Auto**, whatever its source used. Pick the team again if you want it there.
- A delegated subagent also starts on **Auto**. Pick Solo or a team in its own composer and it applies to that subagent's next messages, whether from you or the agent that started it, on top of any instructions it has as a member. The subagents it starts are on **Auto** again.
- Required means the member finished a task in that role, not that T3 Code judged its work. A quick question counts as work too, so it can also end with the warning.
- T3 Code tells the agent not to use its provider's own subagents with a team or Solo, but cannot block them.
- Teams and Solo do not delegate to linked machines. Switch to **Auto** for that.
- Commands such as `/compact` or `/goal` are sent as you typed them, without the team's rules.
