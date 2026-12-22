# Subagents and delegation

T3 Code supports running parallel agents—either spawned natively by a provider or delegated through T3 Code's orchestration tools—so a parent thread can split up research, implementation, or reviews across models, worktrees, or machines.

## Two kinds of subagents

| Type                         | How it starts                                                                                                                                                        | Interactive?                                | Where approvals go                                       |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | -------------------------------------------------------- |
| **T3-delegated subagent**    | Agent calls `delegate_task` (supports choosing another provider/model, an isolated git worktree, or a [linked machine](./remote-access.md#link-another-environment)) | Yes—has its own composer                    | In the child thread (and surfaced via parent)            |
| **Provider-native subagent** | Spawned internally by Claude, Codex, Grok Build, Antigravity, Kimi Code, fx, or Pi                                                                                   | Read-only—message the parent thread instead | Bubbles up to the parent thread with the subagent's name |

> Tip: Type `@` and part of a model name (such as `@opus` or `@opus:opencode`) in your prompt to tell the agent which model to delegate to without changing the current thread's model.

## Follow and manage subagents

- Expand the work duration and select a subagent to see its timeline. Use **Show more** to reveal the remaining agents in place and **Show less** to shorten the list. On mobile, tap the agent count beside the collapsed duration to open **Agents**.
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
- **An existing team without a version** lets the lead delegate by role to the models you saved.
- **A team graph** runs the steps you drew in the order you chose. Each step uses the model and effort its agent has in the graph, so on web and desktop the chat's model menu only shows a model and can't change it. See [Team graphs](#team-graphs).

Turn off **Enable agent teams** to hide the menu and return new tasks to **Auto** across the environment. A named team finishes its current task. A team graph stops when it next tries to start an agent step. Your teams and thread selections are saved for when you turn the feature back on.

### Create your first team

On web or desktop, choose **New team** in the chat's team menu or in **Settings → Agent teams**. This opens the [graph editor](#create-a-team-graph). Give the team a name, check the lead model and add the steps you want. Choose **Publish**, then select the team next to the model in chat.

### Edit an existing team

Choose **Edit graph** in the selected team's chat menu or next to its name under **Saved teams**. A team you made with the earlier form opens as a graph automatically. Required members run in parallel after the lead's first step. Other members are available for the lead to call up to twice each. If the team used the chat's model as lead, check the suggested model before publishing.

Opening a team leaves it unchanged. The first publication turns its entry into version 1. New chats can pick that graph. Chats already using the original team keep working as before until you choose the versioned team there. To make an independent team instead, choose **Duplicate as a new team** in the editor.

### How older teams choose members

On environments that only support the earlier form, **New team** still opens that form. The following settings apply to those teams and to chats still using an original team.

By default, the lead brings in members as needed. It can answer a quick question on its own, ask a researcher to find missing information, or bring in a reviewer once a change is ready.

Choose **Advisor** for a second opinion when several approaches look promising, a decision is uncertain, or attempts keep failing. The lead can ask follow-up questions in the same advisor thread during the task. The advisor weighs the options and recommends a path. The lead makes the decision. You can still add **Review** to check the finished work independently.

If you already named a member “Advisor”, change its **role** to **Advisor** in the team editor. Leave **Always involve** off for occasional advice. T3 Code instructs the advisor to avoid edits and other side effects. The role itself doesn't restrict tool permissions.

Open a member's **Details** to adjust how the lead uses that role.

- **When to use** gives the lead your own condition in place of the role's default. For example, you can ask for a review only after changes to the database. The lead interprets this guidance.
- **Always involve** asks the lead to include the member in every task, even a question. Turning it off restores the previous condition. Teams saved with **Required** keep this setting.
- **Instructions** tell the member how to do the work. Only the member sees them. You can also set the member's permissions here.

If a member marked **Always involve** doesn't finish its part, T3 Code shows an **Agent team incomplete** warning. This check covers participation only. You can ask the lead for the missing work. Nothing restarts automatically.

### How the original team works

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

A team can offer a workflow such as `orchestration:multi-model` as a shortcut. An existing shortcut stays optional when you publish the team as a graph. To set up a shortcut in the earlier form, add a skill in the team editor. Select an installed skill or type its exact name without `$`. The lead's provider must offer it in the thread's project. Saving a team doesn't install or run the skill.

1. Pick the team next to the model on web, desktop, or mobile.
2. Open the team menu again and choose the skill, for example **Use Multi-model**. Its full name appears at the start of your draft. Keep it first and add your request, or remove it from the same menu.
3. Check what you're asking the skill to do before sending. Some workflows include publishing changes. A strategy message waits for its own turn if the agent is busy.

The lead follows the skill's workflow and uses the team's roles, models and permissions for delegation. Automatic continuations stay with that task. Your next ordinary message uses the same team without starting the workflow again. A skill that needs a different runner or a missing role may stop and explain what it needs.

On web and desktop, expand **Agent team** in thread details to see the latest task and earlier work still running. Open a step to see the model, attempts, and the member's report. The lead supplies any waves, dependencies and reasons as it hands out work. T3 Code doesn't schedule steps from these labels or check the report for you.

Token counts cover the member's own input and output when the provider supplied complete data for the task. They exclude provider-native helpers and compaction. A missing count means the usage is unknown.

## Team graphs

A team graph lets you choose which agent does each step, what runs in parallel, where the work branches, and when it waits for you. T3 Code follows the published graph. A router can choose among the branches you defined.

Team graphs use the same **Enable agent teams** switch, which is off by default. They appear only when the environment's server supports them. Update an older server to see them.

### Create a team graph

On web or desktop, open **Settings → Agent teams**. Your graphs are listed under **Saved teams**.

1. Choose **New team** to open a graph with one agent that works on the message and answers. For a starting example, choose **Templates**. The **Starter team** answers questions in chat. For code changes, it builds first, then tests and reviews in parallel.
2. Give the team a name and check the model for each agent. When a role template's suggested model is unavailable, the editor starts with the lead model for that role.
3. Edit the graph on the canvas. Drag steps, connect them, and select a step or connection to change it in the side panel. **Simulate** shows which path the team takes with choices you make. No model runs and nothing is sent.
4. Choose **Publish**. You can close the editor and reopen the draft from **Saved teams**. Unpublished changes live only in this window. On desktop, choose **Keep Editing** when prompted to keep the draft. Automatic updates wait until you publish or discard it.

In the desktop app, choose **Open in its own window** next to the editor's close button to keep the editor beside the main window, which stays free for your threads. **Move back to the main window** returns it to **Settings → Agent teams**, and closing the window closes the editor and keeps a changed draft.

For each agent step, write its task and choose the context it receives.

- **The thread** includes recent messages from completed turns in this chat.
- **A fresh session** starts with only the request and earlier results. Use it for an independent review.
- **Its last session in this run** continues where the same agent last worked.
- **Its session across messages** goes on where this agent stopped, also at an earlier message of the thread. Use it for an agent that should remember what it did for your previous message.
- **Only chosen results** gives the step the results you select. Choose steps that always finish before this one. For example, after parallel tests and review you can use both results. If a router can skip the tests, the editor asks you to remove that input before publishing.
- **Compact** starts a fresh session from a summary of one earlier step's work. Pick that step under **Source step**. Any agent may have run it. The receiving model first summarizes the request, the source step's task and its inputs and result. This extra request runs without tools, the session history or the agents' private instructions.
- **Continue from step** goes on in the session of an earlier step that the same full agent ran. Choose the most recent step in that session. For example, if Review continues Draft, then Publish should continue Review. Two branches of a router can both choose Draft because only one branch runs. If someone else uses the session before the step starts, the run stops and explains why.
- A step that goes on in a session it already worked in isn't sent the request, its files or unchanged earlier results again. It is told what changed, such as the feedback of a send-back. A result that reaches it over a connection with a condition on another step's field is sent again in full. Choose **A fresh session** when it should read everything anew.

The source step must finish on every route before this one, like a chosen result.

### Choose how an agent works

Select an agent's step and choose under **How it works** in the side panel.

- **Full agent** (default) works in the project with its tools and skills, within its permissions.
- **Text only** works from the information passed to the step, without access to the project, tools, skills or thread history. It requires a Claude or Codex model on the server. Switching an agent to text only removes its skills, and it stops working in a worktree and starting subagents. It cannot consult or delegate, and it has no session to go on in, so use a fresh session, chosen results or **Compact**. It can still be a router, send work back, or be consulted. T3 Code never runs a text-only agent as a full agent instead. If its model can't answer without tools here, the run stops before any step starts.

Text-only calls and **Compact** summaries run in an empty folder. Claude skips your personal `CLAUDE.md` and style settings. Codex can still include the global `AGENTS.md` or `AGENTS.override.md` from its sign-in folder. Those instructions can affect the answer and count toward input tokens.

Select **May start subagents and other threads** to let a full agent hand out work on its own, for example to run a skill that uses subagents. They work within the agent's permissions. What they use doesn't count toward the team's limits or token budget.

Choose **Lean** under **Session** for a Claude agent that only reviews, routes or plans. Its sessions open without your skills list, subagent types and MCP servers set up outside T3 Code, so every step it does costs fewer tokens. Skills the agent or its steps name still load. **Lean, project settings only** also leaves out your personal Claude settings: plugins, rules, hooks, permission rules and environment variables set there. Only skills that live in the project load, and a hook or deny rule you rely on for safety no longer applies to that agent. A lean agent can't start subagents. The editor's chat can turn on **Lean** for you, and leaves **Lean, project settings only** for you to choose. The saving is a fixed part of each session's start: large for a short step that runs often, such as a review after each send-back, and a few percent of one long step.

A step uses its agent's skills. To load others for one step, choose **Only for this step** under its skills. An empty list means no skills.

A step can also work in the worktree of an earlier step. Choose that step under where this one works, for example to let a reviewer run the tests on the builder's uncommitted changes. Both steps see and change the same files. If that worktree is gone when the step starts, the run stops and names the step.

A step with no decision to make can finish with its reply. It doesn't need an extra tool call to submit the result. A router with an agent must still select a valid branch. A reply that only describes the branch fails the step.

### Let the run decide from fields

A field is a short value an agent must submit with its result, such as `verdict` with the allowed values `pass` and `fail`. Connections can then depend on it, so T3 Code decides where the work goes instead of the agent.

1. Select the agent's step and choose **Add field**. Give it a name and, if you can, its allowed values. Say what it means so the agent knows what to submit.
2. Select a connection and choose **When a field has a value**. The field can come from this step or from one that always runs before it.

A connection can also depend on your message: on its first word, how it starts, or what it contains. For example, start a message with `hotfix` to skip the planning step. Use a plain word: a message that starts with a slash command, such as `/hotfix`, never starts a team.

- A **Next** connection with a condition runs only when the condition holds. Each step still needs one way on without a condition.
- A **Send back** with a condition sends the work back on its own when the condition holds, up to its limit. The agent doesn't choose it.
- A router can work without an agent. It takes the first branch whose condition holds, or else the one branch without a condition, and no model runs.

**Simulate** asks for the message and the field values, so you can check each path before publishing.

### Run a project script

A script step runs one executable file from the project and hands what it prints to the next step. No model runs. To add one, add a step and choose **Script: run a project file**.

1. Put the file in the project and make it executable (`chmod +x`). The script runs under the server's operating system account, in the thread's worktree or project folder. Only use a script you would run yourself.
2. Under **Project file**, enter its path relative to the project folder, such as `scripts/team/check-results.mjs`. It runs as a program, never through a shell.
3. Add **Arguments** if it needs any. Each argument is passed exactly as written. For example, `$HOME` and `*` stay literal.
4. Under **Results it reads**, check each earlier result the script needs. The script receives the message and only the checked results as JSON on standard input. Leave all boxes unchecked to send an empty `inputs` list.

   ```json
   {
     "request": "Ship the importer.",
     "inputs": [{ "name": "Draft", "result": "Drafted the importer." }]
   }
   ```

Its standard output, at most 32,000 characters, becomes the step's result. The step fails if the output exceeds that limit or contains invalid UTF-8. A nonzero exit fails the step. A failure shows only how the script ended, never what it wrote to standard error. A script has a minute to finish and is then stopped. It gets a minimal environment, without your tokens or T3 Code's own credentials. A script step can't send work back.

This example checks the selected results for `TODO`. Pass another word as the first argument to check for it instead. A match fails the step.

```js
#!/usr/bin/env node
// scripts/team/check-results.mjs
let data = "";
process.stdin.on("data", (chunk) => (data += chunk));
process.stdin.on("end", () => {
  const { inputs } = JSON.parse(data);
  const word = process.argv[2] ?? "TODO";
  const flagged = inputs.filter(({ result }) => result.includes(word));
  if (flagged.length > 0) process.exit(1);
  console.log(`No ${word} in: ${inputs.map(({ name }) => name).join(", ")}.`);
});
```

Before the first step, T3 Code records the SHA-256 of each script file in the thread's worktree or project folder. Use a readable file of at most 16 MiB that already exists when the run starts. You can use an uncommitted file.

The request shows the path, SHA-256 and arguments. Only approve a file and dependencies you trust. T3 Code checks the file again before starting it. If the contents have changed, even during an earlier step, the script won't run. Restore the original contents and retry, or send the message again to approve a new version. The check covers only the entry file. Its interpreter, imports and other programs can change independently.

A retry or a send-back that reaches the script again asks again. To be asked only once, choose **Once for each team run** under **When to ask you**. The script can then run again in the same run without asking, with exactly the approved file and arguments. The results it reads can differ each time, so choose this only for a script that is safe with any of them. The next message asks again. Declining cancels the run. Simulating or importing a team never runs a script, and the editor's chat can't add a script or change its file or arguments.

Only a person signed in to T3 Code with permission to run commands on this machine (`terminal:operate`) can approve a script. Scripts don't run in a thread started through a link that can't run commands here, or when your organization limits threads below Full access or turns project commands off.

If T3 Code stops or restarts while a script runs, the step fails and the script isn't run again on its own. Retry it to run it again.

Select a step and open one of its **Connections** to change the destination. Choose **Add a connection** to keep the current route and add another.

- **Next** hands the result on. Several from one step run in parallel, and a step waits for all that ran.
- A **Router** step picks exactly one branch by its label.
- **Send back** returns the work to an earlier step, up to its limit per run. Everything after that step runs again. When steps run in parallel, the others finish first, so the earlier step gets all their feedback at once.
- **Consult** lets a step ask another agent for advice, up to its limit, and then carry on itself.
- **Delegate** hands part of the task to another agent and returns its result to the step that asked. Both **Consult** and **Delegate** can also call a subflow.
- An **Approval** step waits for your decision.
- Use **Subflow** to run the same set of steps in several places. The parent step waits for the subflow to finish.

An agent can run several steps. Editing it changes every step it runs. To change one step only, choose **Own copy for this step**. You can also copy or link an agent from another saved team. A linked agent changes only when you choose **Update to v…**.

### Ask an agent to change the graph

The side panel's **Chat** is a full chat with an agent, like any thread. Choose **Start chat**. To let the agent read a project, pick that project first; with **No project** it works in an empty folder and reads no code. The agent can search the web, open links and use skills and MCP servers, on any provider and model you choose in the message box. It has no team menu and always works on **Auto**. It also reads the draft you are editing and can propose changes to it.

Discuss the team in plain words, such as "add a second review", "use another model for this step" or "build a team around this skill". Select a step, agent or connection to ask about it.

The agent can also simulate the team, or a change before it proposes it. Ask "what happens when the review fails three times?" and it walks that path and reads the whole log: each step that would start, each branch and send-back, and where a limit stops the run. Like **Simulate**, this runs no model. It doesn't see the choices you make in the **Simulate** panel.

When the agent proposes changes, choose **Before** for the current draft or **After** for the proposal. The comparison above the canvas highlights the words that changed, even when every step stays in place. Select a change in the proposal to see it on the canvas. Further requests build on the proposal.

Choose **Apply to draft** to keep the changes, or **Reject** to discard them. **Undo** brings the previous draft back. If you edit the draft while the agent works, its proposal is dropped: ask again.

- The chat doesn't appear among your threads. A saved team keeps its chat: open the team again, on this device or another, and the conversation is there. End the chat to delete it and start a new one, in another project if you like; the team remembers the last project.
- A team that isn't published yet keeps its chat only while its draft is open in this window. Its first publication makes the chat the team's.
- A proposal can add skills to an agent, and shows each one before you apply it. It can't give an agent more access to your files and commands, move an agent out of its own worktree, link to another team, or add or change a script. Make those changes yourself.
- Applying a proposal never publishes it.
- The chat is unavailable when your organization manages agent teams.

### Versions

Each publish adds a version and keeps the ones before it. **Versions** shows them. Open an older version to view it, use it as the draft, or start a new team from it.

A thread uses the version you picked. When a new version is available, choose **Update** next to the message box to use it for future messages. Work already running or waiting in the queue keeps its original version.

If someone else publishes while you edit, T3 Code keeps your draft and tells you about the new version. Review it before publishing again.

**Archive the team** hides it from the list of new choices. Threads that have already picked a version can keep using it. **Restore the team** brings it back. You can have up to 100 active team graphs per environment. Archive one to make room for a new or restored team.

**Export to a file** saves the graph to share. The file includes agent instructions but leaves out accounts and machine settings. Check the instructions for private information before sharing the file. **Import** opens it as a new draft. Nothing runs. Confirm the suggested models and choose a replacement for any that are unavailable here.

### Run a team graph

Pick the graph in the team menu next to the model, then send your message. Full agents work in step threads, either in the current workspace or in a worktree of their own. Their permissions cannot exceed the thread's. Text-only agents and scripts have no step thread. Approving a script lets it run with the server account's access to the machine.

If the selected version, a model or its options are unavailable, or teams are turned off while your message waits, the run stops and the thread explains why.

Open the thread details to follow the run on its pinned graph. Select a step to inspect its attempts or open a full agent's thread.

- **Pause** finishes the steps already running and starts no new ones. **Resume** goes on.
- A failed step pauses the run. Retry it, or stop the run.
- A team can have a **Token budget**. Once its steps used that many tokens, the run pauses before it starts more work. Work already running finishes, so a run can go over. Each **Resume** allows as many tokens again. Input tokens include cache reads. Subagents and providers that report no usage count as nothing.
- When a send-back limit is used up, the run pauses. Resuming goes on without sending the work back again.
- **Stop** ends the run and its steps. A stopped run can't be resumed. Send a new message to start again.
- At an approval step, choose **Approve** to continue or **Decline** to stop. If the step has a send-back connection, declining sends the work back up to its limit. Where a note field is available, your note goes with the decision.

Only a person signed in to T3 Code can approve, decline or control a run. An agent, a guest or another tool cannot.

Open the run journal on the web or desktop, or expand the team on your phone. You can see input and output tokens, cache reads and writes, and model requests for each attempt and the whole run. Input tokens already include cache reads and writes. The request count reflects the responses T3 Code saw from the model. One turn can take several requests. A script shows **No model use**.

- **Usage not reported** means the provider gave no counts for that attempt.
- **(incomplete)** means some of the work went uncounted, so the numbers are a lower bound. This happens when one turn of an attempt reported nothing, when the provider ran its own helpers or compaction, or when a total adds steps whose providers report different counters.
- T3 Code reports usage without estimating a price. To reduce input, try **Only chosen results** or use **Text only** for steps that need no tools. **Compact** adds a request for the summary, so it can cost more on a short handoff.

A message you send during a run waits for its own turn, even when the team is waiting for your approval. Sending a message leaves that decision open. When the run finishes, the thread shows the final step's result as the answer.

On web or desktop, choose **Review in the editor** on a finished run to ask the editor how the team could improve. It opens a separate draft based on that run's version. You decide which changes to apply and publish. Choose **Copy as a new team** to try a variation independently. The editor sees how each step ended, its timing and usage. The review leaves out the original message, step replies, script output and errors. You can include relevant details in your question. To review another run, choose **Review in the editor** on that run.

### Limits and compatibility

- Archiving the published graph takes it out of the team menu for new chats. Choose **Restore** in **Saved teams** to offer it again.
- A run allows up to 128 agent turns and script attempts combined, including retries. It can recover from five server restarts during active work. Restarts while paused or waiting only for your decision don’t count.
- People watching through a guest link see the final answer. The step journal and agent instructions stay private. A guest's message can't start a team graph.
- On phones you can pick and update a version, follow steps, approve or decline, pause, resume, retry and stop. Create and edit graphs on web or desktop.
- Text-only agents, scripts, **Compact**, **Continue from step**, fields, conditions, a token budget and the other newer settings need an updated T3 Code on the environment. An older one can't save or run such a team, and an exported file with them doesn't open in an older version.
