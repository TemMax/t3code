# ACP providers

T3 Code can run any coding agent from the official [ACP Registry](https://agentclientprotocol.com/get-started/registry) or any local ACP-compatible command. Enable built-in providers such as Codex, Claude, Grok Build, OpenCode, Pi, GitHub Copilot, and Antigravity directly in **Settings → Providers**.

T3 Code negotiates ACP v2 preview when supported and falls back to ACP v1 automatically. For `claude-agent-acp`, set `CLAUDE_AGENT_ACP_EXPERIMENTAL_V2=0` in the instance's environment overrides if you need ACP v1.

## Add an agent

- **From the ACP Registry**: Open **Settings → Providers → Add provider**, search under **More agents** for an agent compatible with your server, click **Choose**, then **Add provider**. T3 Code then opens its settings, where you sign in. Registry agents are third-party code—review an agent's source and license before adding it. On mobile, choose **Add provider → ACP Registry**; the agent is downloaded onto each environment you chose when you add it.
- **Local ACP command**: Choose **Add provider → Set up manually → Run a local command**, then enter the command, its literal arguments (one per row—no shell expansion; e.g., `dsh` with `--profile` and `acp`), and a display name. On mobile, choose **Add provider → Enter manually** and set **Agent source** to **Local command**.

## Kimi Code

Add **Kimi Code** from the registry or use the local executable `kimi` with the argument `acp`. If Kimi stores sessions outside `~/.kimi-code`, set `KIMI_CODE_HOME` in the provider's environment on the server.

With the agent team set to **Auto**, ask Kimi to use its **Agent** tool, for example “Use a subagent to review the tests.” Open **Agents** in the thread to inspect the task and its result. T3 Code reads the child’s activity from Kimi's local session files. A wrapper that keeps them on another machine can limit what you see.

By default, Kimi subagents inherit the main model and its reasoning effort. To give them a separate model, open **Settings → Providers → Kimi Code → Kimi Code settings → Configure**. Choose a default and leave the other models unchecked to pin subagents to it. Check additional models to let Kimi choose among them. The reasoning effort applies to the whole pool.

**Save** updates the Kimi Code CLI configuration shared by all clients using the same Kimi home. Start a new thread to use the settings. To undo the change, choose **Use the main model** and save. For separate configurations, give each provider its own `KIMI_CODE_HOME`.

A long Kimi conversation costs more after a break: once Kimi's prompt cache is gone, the next message re-reads the whole context at the full rate. Two settings keep that in check:

- **Auto-compact at** in **Kimi Code settings** sets how full the context window gets before Kimi compacts on its own: 50% to 90%, where Kimi's default is 85%. A lower value keeps the context, and each message, smaller.
- **Compact idle threads** in **Settings → Providers → Advanced** applies to Kimi too. With **When you return**, a thread over 200,000 tokens that sat idle past Kimi's cache lifetime shows **Compact** next to Send; click it to switch to **Keep** and send with the full history. T3 Code uses the lifetimes Kimi Code itself goes by: 30 minutes for the K3 models on a subscription and an hour for the others. They are Kimi's estimates, so **Before the cache expires** works like **When you return** for Kimi.

T3 Code repeats two of Kimi's own cautions where you choose: the model list marks **K3.1 Pro Highspeed** as using about twice the quota of K3.1 Pro, and the reasoning levels say that changing the level in a running thread can drop the prompt cache.

When Kimi reports usage, the agent list shows each subagent's model and input and output tokens. Input includes cached tokens. These counts measure work and do not directly indicate the percentage of your plan used.

To continue automatically after a Kimi subscription limit, allow **Usage access** for Kimi in **Settings → Providers** and enable **Settings → Threads → Resume after usage limits**. When Kimi names the limit and supplies its next reset, T3 Code schedules a continuation in the same thread. If the reset time is missing, use **Resume** after your quota renews.

## Installation and updates

Registry agents run on your T3 Code server (including when accessed remotely) and install under `<t3-home>/tools/<agent-id>/<version>/` with SHA-256 verification when provided. T3 Code checks for Registry updates in the background and installs them on the next provider refresh. Set **Executable override** to use your own local binary instead.

## Sign in

Open the agent's account section in **Settings → Providers** and click **Sign in** (choose an auth method if multiple are offered).

- **Browser sign-in**: Opens the auth URL on your device while the agent runs on the server.
- **Terminal sign-in**: Runs in an in-app terminal on the server (or uses a response field on mobile).
- **API keys**: Add required variables in the instance's **Environment variables**.

Credentials stay in the agent's own store; changing a shared login stops running threads for that agent on the server while keeping history.

## Models, commands, and native sessions

- **Models & options**: Reported automatically by the agent in the model picker. Add unlisted model IDs under **Custom models**.
- **Commands & skills**: Agent slash commands appear under **Provider** in `/`; `$`-prefixed commands appear in the `$` skill menu.
- **Native sessions**: When supported by the agent, select it in **Settings → Providers**, choose a project, and select **List sessions** to import existing sessions into T3 Code threads. On mobile, open the agent in **Settings → Providers** and tap **Native sessions**.
- **Text generation**: Select an ACP model in **Settings → Threads → Text generation model** to generate titles, commit messages, and PR descriptions.

## Permissions and terminals

Registry agents enforce their own sandbox and approval rules (switchable via their mode picker in model options). When an agent asks for approval, T3 Code answers according to the thread's [permission mode](./permission-modes.md):

- **Supervised**: Shows approval requests in chat.
- **Auto-accept edits**: Auto-approves edits inside the thread's folders; asks for everything else.
- **Auto** and **Full access**: Approves automatically.

File reads and searches never wait for approval. Devin runs commands in T3 Code terminals; other agents run their own terminals and report output/exit status.

## Token usage

T3 Code records per-turn token usage from any ACP agent that returns standard `PromptResponse.usage` counters (leaving turns as unavailable when an agent omits `usage`). Older agents that report cumulative session totals instead of per-turn counters can inflate recorded turn totals until fixed upstream.

## Checkpoints

Checkpoint rollback restores workspace files as usual. Because ACP agents cannot rewind their own conversation, the next turn starts a fresh session with the kept conversation history.
