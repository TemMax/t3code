# Team flow editor

Checks the assistant in the chat beside the team editor: whether a model, given the real brief its `t3_team_draft` tool returns, picks the agent settings a request calls for and can say what each one costs. The settings are the ones a person cannot judge from their names: a text-only agent, a lean session and its two levels, subagents, a router without an agent, a step's context and a token budget.

Each case is one message from a person about one draft. The answer is a reply and, when the team should change, one proposal, or one simulation the assistant runs before it can answer. A simulation goes through the server's own scenario check and is walked: the log it returns must show the run the case asks about. A proposal goes through `checkTeamFlowProposalReply`, the check the editor runs, so a sample fails when the editor would refuse it.

## Run

```sh
cd evals
pnpm team-flow-editor --model claude-sonnet-5-5 --out runs/editor-sonnet --samples 3
pnpm team-flow-editor --model claude-haiku-5-5 --out runs/editor-one --case says-whom-lean-helps --samples 1
```

- Runs the Claude CLI with no tools and your local login. Only `claude-*` models.
- Flags: `--model <id>`, `--out <dir>`, `--samples <n>` (default 3), `--case <id>` (repeatable).
- A sample fails when the editor would refuse its proposal, when it changes the team where the case wants only an answer or the reverse, when it simulates where the case wants none or the reverse, when the team after it breaks the case's `team` check, or when its words to the person lack a pattern in `says`. A case fails when half or more of its samples fail.
- Writes `results.json`, with every reply, and `summary.txt` with the run's cost.
- Cost: 13 cases times the sample count of calls with a prompt of about four thousand tokens.

The patterns in `says` only catch an answer that leaves the reason out. Read the replies in `results.json` before you trust a pass: a reply can name the reason and still advise badly.

## Add a case

Add an entry to `cases.ts`: the draft in `context`, the person's `message`, whether the answer must change the team (`proposes`), a `team` check of the team after the answer, whether it must simulate (`simulates`, with a `walk` check of the log), and the patterns its words must contain (`says`). `rename-control` and `thorough-review-control` are the controls: an ordinary edit must leave every agent's settings alone, and a request for better work must change the team without cutting a session. `run.test.ts` checks, without a model, that every case starts from a valid team and that the grader tells a good answer from a bad one.
