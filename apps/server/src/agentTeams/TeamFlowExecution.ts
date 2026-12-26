/**
 * The work a team flow step does without a thread: a text-only agent's tool-free answer, and a
 * project script a person approved. Both run only from the pinned graph's static data.
 */
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { isRuntimeModeAbove } from "@t3tools/contracts/providerPolicy";
import { isProviderAvailable, isProviderTextGenerationCapable } from "@t3tools/contracts/server";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import type { TeamFlowScript, TeamFlowUsage } from "@t3tools/contracts/teamFlow";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import { digestTeamFlowScript, runTeamFlowScript } from "./TeamFlowScript.ts";

export class TeamFlowExecutionError extends Schema.TaggedError<TeamFlowExecutionError>()(
  "TeamFlowExecutionError",
  {
    /** Safe to show in the run and its journal. */
    reason: Schema.String,
    /** For server logs only; never shown or sent. */
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export interface TeamFlowTextRequest {
  readonly projectId: ProjectId;
  readonly modelSelection: ModelSelection;
  readonly prompt: string;
  /** A strict JSON Schema for a step with a choice to make; absent asks for plain text. */
  readonly outputSchema?: Readonly<Record<string, Schema.Json>> | undefined;
}

export interface TeamFlowTextAnswer {
  /** The plain reply, or the reply object as a JSON string when a schema was given. */
  readonly text: string;
  /** What the provider reported; absent when it reported nothing. */
  readonly usage?: TeamFlowUsage;
}

export interface TeamFlowScriptRequest {
  readonly thread: Pick<OrchestrationV2AppThread, "projectId" | "worktreePath" | "linkOrigin">;
  readonly script: TeamFlowScript;
  /** JSON text, the script's only input. */
  readonly stdin: string;
  /** The digest the run pinned for the script's file; without one the script does not run. */
  readonly sha256: string | undefined;
}

export interface TeamFlowScriptPinRequest {
  readonly thread: Pick<OrchestrationV2AppThread, "projectId" | "worktreePath">;
  readonly paths: ReadonlyArray<string>;
}

export interface TeamFlowScriptPin {
  readonly path: string;
  readonly sha256: string;
}

const TEXT_TIMEOUT_MS = 300_000;
const WORK_DIRECTORY = "team-flow-text";

/**
 * Why a project script cannot run for `thread` under `limits`, or undefined. It runs code from the
 * project on this machine, so it takes what any command there takes: no fenced link, and an
 * organization that allows Full access and project commands.
 */
export function teamFlowScriptPolicyProblem(
  thread: Pick<OrchestrationV2AppThread, "linkOrigin">,
  limits:
    | {
        readonly maxRuntimeMode?: Parameters<typeof isRuntimeModeAbove>[1];
        readonly worktreeLayoutCommands?: boolean;
      }
    | undefined,
): string | undefined {
  if (TaskFolders.projectCommandsForLink(thread.linkOrigin) !== "permitted")
    return "This thread was started through a link that cannot run commands here, so its scripts do not run.";
  if (isRuntimeModeAbove("full-access", limits?.maxRuntimeMode))
    return "Your organization limits threads below Full access, so project scripts do not run.";
  if (limits?.worktreeLayoutCommands === false)
    return "Your organization turned project commands off, so project scripts do not run.";
  return undefined;
}

// Provider CLIs can put their raw stderr after "command failed:"; only the sentence before it shows.
const publicTextError = (detail: string) => {
  const failed = /^(.*?command failed)\b/i.exec(detail);
  if (failed !== null) return `${failed[1]}.`;
  return detail.length <= 300 ? detail : `${detail.slice(0, 299)}…`;
};

export class TeamFlowExecution extends Context.Service<
  TeamFlowExecution,
  {
    /** Why `modelSelection` cannot answer a text-only step here, or undefined when it can. */
    readonly textProblem: (
      modelSelection: ModelSelection,
      projectId: ProjectId,
    ) => Effect.Effect<string | undefined>;
    /** One tool-free answer from exactly the selected model, in an empty folder. */
    readonly answer: (
      request: TeamFlowTextRequest,
    ) => Effect.Effect<TeamFlowTextAnswer, TeamFlowExecutionError>;
    /**
     * The SHA-256 of each script file as it is now in the thread's folder, read only. A path that
     * cannot be read there gets no pin, so its step never runs.
     */
    readonly pinScripts: (
      request: TeamFlowScriptPinRequest,
    ) => Effect.Effect<ReadonlyArray<TeamFlowScriptPin>, TeamFlowExecutionError>;
    /** Runs an approved script once in the thread's own folder; the result is its output. */
    readonly runScript: (
      request: TeamFlowScriptRequest,
    ) => Effect.Effect<string, TeamFlowExecutionError>;
  }
>()("t3/agentTeams/TeamFlowExecution") {}

const make = Effect.gen(function* () {
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;
  const projects = yield* ProjectService.ProjectService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // The server's own platform services run the script; nothing of a request chooses them.
  const local = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  >();

  const generatorFor = Effect.fn("TeamFlowExecution.generatorFor")(function* (
    selection: ModelSelection,
    projectId: ProjectId,
  ) {
    const instance = yield* registry.getInstance(selection.instanceId);
    if (instance === undefined)
      return { problem: `No provider "${selection.instanceId}" is set up here.` } as const;
    const provider = yield* instance.snapshot.getSnapshot;
    const name = instance.displayName ?? provider.displayName ?? provider.driver;
    const generate = instance.textGeneration.generateTeamFlowText;
    if (generate === undefined)
      return {
        problem: `${name} cannot answer with its tools turned off, so it cannot run a text-only agent. Choose a Claude or Codex model.`,
      } as const;
    const current = yield* settings.getSettings.pipe(Effect.option);
    if (
      Option.isNone(current) ||
      !instance.enabled ||
      !provider.enabled ||
      !resolveProjectProviderInstanceEnabled(current.value, projectId, selection.instanceId)
    )
      return { problem: `${name} is turned off.` } as const;
    if (
      !provider.installed ||
      provider.auth.status === "unauthenticated" ||
      provider.status === "error" ||
      !isProviderAvailable(provider) ||
      !isProviderTextGenerationCapable(provider)
    )
      return { problem: `${name} is not ready. Check it in Settings → Providers.` } as const;
    const model = provider.models.find(
      (candidate) =>
        candidate.slug === selection.model || candidate.aliases?.includes(selection.model) === true,
    );
    if (model === undefined || model.supportsTextGeneration === false)
      return {
        problem: `${name} does not offer ${selection.model} for a text-only agent.`,
      } as const;
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    if (exhaustedUsageWindow(provider, now, selection.model))
      return { problem: `${name} has used up its usage for ${selection.model}.` } as const;
    return { generate } as const;
  });

  const textProblem: TeamFlowExecution["Service"]["textProblem"] = (selection, projectId) =>
    generatorFor(selection, projectId).pipe(
      Effect.map((found) => ("problem" in found ? found.problem : undefined)),
    );

  const answer: TeamFlowExecution["Service"]["answer"] = Effect.fn("TeamFlowExecution.answer")(
    function* (request) {
      const found = yield* generatorFor(request.modelSelection, request.projectId);
      if ("problem" in found) return yield* new TeamFlowExecutionError({ reason: found.problem });
      // An empty folder of its own: no project, instructions or files are near the model.
      const cwd = path.join(config.providerStatusCacheDir, WORK_DIRECTORY);
      yield* fs.makeDirectory(cwd, { recursive: true }).pipe(
        Effect.mapError(
          (cause) =>
            new TeamFlowExecutionError({
              reason: "Could not prepare the answer's folder.",
              cause,
            }),
        ),
      );
      const reply = yield* found
        .generate({
          cwd,
          prompt: request.prompt,
          modelSelection: request.modelSelection,
          timeoutMs: TEXT_TIMEOUT_MS,
          ...(request.outputSchema === undefined ? {} : { outputSchema: request.outputSchema }),
        })
        .pipe(
          Effect.mapError(
            (cause) => new TeamFlowExecutionError({ reason: publicTextError(cause.detail) }),
          ),
        );
      return reply.usage === undefined
        ? { text: reply.text }
        : { text: reply.text, usage: { ...reply.usage } };
    },
  );

  /** The thread's own checkout: its worktree, or the project folder it works in. */
  const scriptFolder = Effect.fn("TeamFlowExecution.scriptFolder")(function* (
    thread: Pick<OrchestrationV2AppThread, "projectId" | "worktreePath">,
  ) {
    const refuse = (reason: string) => new TeamFlowExecutionError({ reason });
    const project = yield* projects
      .getById(thread.projectId)
      .pipe(Effect.mapError(() => refuse("Could not read the thread's project.")));
    if (Option.isNone(project)) return yield* refuse("The thread's project no longer exists.");
    return thread.worktreePath ?? project.value.workspaceRoot;
  });

  const pinScripts: TeamFlowExecution["Service"]["pinScripts"] = Effect.fn(
    "TeamFlowExecution.pinScripts",
  )(function* (request) {
    if (request.paths.length === 0) return [];
    const cwd = yield* scriptFolder(request.thread);
    return yield* Effect.forEach(request.paths, (path) =>
      digestTeamFlowScript({ cwd, path }).pipe(
        Effect.provide(local),
        Effect.map((sha256) => [{ path, sha256 }]),
        Effect.orElseSucceed((): ReadonlyArray<TeamFlowScriptPin> => []),
      ),
    ).pipe(Effect.map((pins) => pins.flat()));
  });

  const runScript: TeamFlowExecution["Service"]["runScript"] = Effect.fn(
    "TeamFlowExecution.runScript",
  )(function* (request) {
    const refuse = (reason: string) => new TeamFlowExecutionError({ reason });
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(() => refuse("Could not read this environment's settings.")),
    );
    if (!current.enableAgentTeams) return yield* refuse("Agent teams are turned off.");
    const problem = teamFlowScriptPolicyProblem(
      request.thread,
      settings.managedPolicy?.limits ?? undefined,
    );
    if (problem !== undefined) return yield* refuse(problem);
    if (request.sha256 === undefined)
      return yield* refuse(
        "This run began before T3 Code recorded which script file it approves, so the script does not run. Send the message again to start a fresh run.",
      );
    const cwd = yield* scriptFolder(request.thread);
    return yield* runTeamFlowScript({
      cwd,
      script: request.script,
      stdin: request.stdin,
      sha256: request.sha256,
    }).pipe(
      Effect.provide(local),
      Effect.mapError((error) =>
        // A failed script's stderr can hold anything it printed: only the reason before it shows.
        refuse(error.kind === "exit-code" ? error.reason.replace(/:[\s\S]*$/, ".") : error.reason),
      ),
    );
  });

  return TeamFlowExecution.of({ textProblem, answer, pinScripts, runScript });
});

export const layer = Layer.effect(TeamFlowExecution, make);
