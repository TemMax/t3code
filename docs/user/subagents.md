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

Agent teams are off by default. To use them, open **Settings → Agent teams** on web or desktop and turn on **Enable agent teams**. This makes the team menu available in every chat on every device connected to that environment.

Pick an option next to the model. Your choice applies to this thread starting with your next message. Changing the selection leaves messages already in the queue alone.

- **Auto** (default): the agent decides when to delegate and to which model.
- **Solo**: the agent works alone. T3 Code refuses its delegated tasks and follow-ups to earlier ones. New threads you ask for still work.
- **A team**: the agent leads, and delegates by role to the models you saved for the team.

Turn off **Enable agent teams** to hide the menu and return new tasks to **Auto** across the environment. Work already in progress keeps its team. Your teams and thread selections are saved for when you turn the feature back on.

### Create your first team

On web or desktop, you can start in a chat while writing a message.

1. Open the team menu next to the model. Choose **Implement a spec** or **Complex debugging**, or start from scratch.
2. Check the roles and models. Both templates keep your current model as lead. If a suggested model and effort are missing or available on several accounts, choose which model to use.
3. Choose **Create and use**. Your draft stays in the composer until you send it. This thread now uses the team. Other threads keep their own choices.

Go to **Settings → Agent teams** on web or desktop to edit the team or create more.

You can also choose a specific lead model. The composer selects it when you pick the team, and you can change it later.

### Choose when a member helps

By default, the lead brings in members as needed. It can answer a quick question on its own, ask a researcher to find missing information, or bring in a reviewer once a change is ready.

Choose **Advisor** for a second opinion when several approaches look promising, a decision is uncertain, or attempts keep failing. The lead can ask follow-up questions in the same advisor thread during the task. The advisor weighs the options and recommends a path. The lead makes the decision. You can still add **Review** to check the finished work independently.

If you already named a member “Advisor”, change its **role** to **Advisor** in the team editor. Leave **Always involve** off for occasional advice. T3 Code instructs the advisor to avoid edits and other side effects. The role itself doesn't restrict tool permissions.

Open a member's **Details** to adjust how the lead uses that role.

- **When to use** gives the lead your own condition in place of the role's default. For example, you can ask for a review only after changes to the database. The lead interprets this guidance.
- **Always involve** asks the lead to include the member in every task, even a question. Turning it off restores the previous condition. Teams saved with **Required** keep this setting.
- **Instructions** tell the member how to do the work. Only the member sees them. You can also set the member's permissions here.

If a member marked **Always involve** doesn't finish its part, T3 Code shows an **Agent team incomplete** warning. This check covers participation only. You can ask the lead for the missing work. Nothing restarts automatically.

### How the team works

- A member always runs on its saved model and options. The agent cannot change them, so an `@model` mention does not override the team. The member's permissions are the narrowest of its own, the thread's, and what the agent asked for.
- A role the team lacks, a deleted team, or an unavailable model is refused. T3 Code never substitutes another model.
- The agent's later messages to a member are held to the same model, options and permissions, whether the member is still working or done. If the member's thread was switched to something else, they are refused.
- A member you message directly keeps its role in its own team. A subagent started on **Auto** or by another team joins the current team only when the agent itself sends it work. Until then it gets no member instructions, can change model, and does not count toward the team's participation check.
- No agent can switch the model or options of a member's thread while the member has unfinished or queued work. You still can, in the member's own composer.
- People watching through a guest link cannot see member instructions.

Good to know:

- Work in progress keeps the team it started with. If you change or edit the team meanwhile, results that come back to the agent still use the old one. After a switch to Solo, a member already at work finishes, but the agent cannot queue more for it.
- A fork or side chat starts on **Auto**, whatever its source used. Pick the team again if you want it there.
- A delegated subagent also starts on **Auto**. Pick Solo or a team in its own composer and it applies to that subagent's next messages, whether from you or the agent that started it, on top of any instructions it has as a member. The subagents it starts are on **Auto** again.
- T3 Code tells the agent not to use its provider's own subagents with a team or Solo, but cannot block them.
- Teams and Solo do not delegate to linked machines. Switch to **Auto** for that.
- Commands such as `/compact` or `/goal` are sent as you typed them, without the team's rules.

## Use a skill for one task

A team works without a skill. To offer a workflow such as `orchestration:multi-model`, add a skill in the team editor. Select an installed skill or type its exact name without `$`. The lead's provider must offer it in the thread's project. Saving a team doesn't install or run the skill.

1. Pick the team next to the model on web, desktop, or mobile.
2. Open the team menu again and choose the skill, for example **Use Multi-model**. Its full name appears at the start of your draft. Keep it first and add your request, or remove it from the same menu.
3. Check what you're asking the skill to do before sending. Some workflows include publishing changes. A strategy message waits for its own turn if the agent is busy.

The lead follows the skill's workflow and uses the team's roles, models and permissions for delegation. Automatic continuations stay with that task. Your next ordinary message uses the same team without starting the workflow again. A skill that needs a different runner or a missing role may stop and explain what it needs.

On web and desktop, expand **Agent team** in thread details to see the latest task and earlier work still running. Open a step to see the model, attempts, and the member's report. The lead supplies any waves, dependencies and reasons as it hands out work. T3 Code doesn't schedule steps from these labels or check the report for you.

Token counts cover the member's own input and output when the provider supplied complete data for the task. They exclude provider-native helpers and compaction. A missing count means the usage is unknown.
