# Team flow steps

Checks a team flow step's agent: whether a model, given T3's real step prompt and output schema, takes the consult, delegate or send-back route the task calls for, by the right id, and none when the work is ordinary or the route is used up. The schema names routes only by node ids, so the prompt has to say what each id is.

Each case builds its run state with the shared runtime (`applyTeamFlowInput`), so the prompt, the schema and the remaining limits are the ones a real run would have, including a step resumed after a consult and a step inside a subflow.

## Run

```sh
cd evals
pnpm team-flow-steps --model claude-haiku-5-5 --out runs/steps-haiku --samples 3
pnpm team-flow-steps --model claude-haiku-5-5 --out runs/steps-one --case consult-the-named-expert --samples 1
```

- Runs the Claude CLI with no tools and your local login. Only `claude-*` models.
- Flags: `--model <id>`, `--out <dir>`, `--samples <n>` (default 3), `--case <id>` (repeatable).
- A sample fails when it calls or sends back to another id than the case wants, takes a route where the case wants none, or calls with an empty question. A case fails when half or more of its samples fail.
- Writes `results.json` and `summary.txt` with the run's cost.
- Cost: 5 cases times the sample count of calls with a prompt under a thousand tokens.

## Add a case

Add an entry to `cases.ts`: the graph, the request, the earlier steps' answers that bring the run to the step, the step's node, and the route it must take (`consult`, `returnTo`, or `none`). `no-route-needed-control` and `used-up-consult-control` are the controls. `run.test.ts` checks, without a model, that every case reaches its step and that the prompt names each id the schema offers next to its step's name.
