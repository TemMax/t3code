import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  type CodexSettings,
  DEFAULT_TEXT_GENERATION_REASONING_EFFORT,
  type ModelSelection,
  type ServerProvider,
  TextGenerationError,
} from "@t3tools/contracts";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";

import { resolveAttachmentPath } from "../attachmentStore.ts";
import { inferImageExtension } from "../imageMime.ts";
import * as ServerConfig from "../config.ts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  codexExecLaunchArgs,
  codexMcpListLaunchArgs,
  resolveCodexLaunchArgs,
} from "../provider/codexLaunchArgs.ts";
import { codexAppServerEnvironment, probeCodexCliVersion } from "../provider/CodexProvider.ts";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import {
  normalizeCliError,
  readTeamFlowProposalOutput,
  toJsonSchemaObject,
} from "@t3tools/provider-core/server/textGenerationUtils";
import {
  codexModelFamily,
  getModelSelectionStringOptionValue,
  readCustomModelEntries,
} from "@t3tools/shared/model";
import { getCodexServiceTierOptionValue } from "../codexModelOptions.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";

const CODEX_TIMEOUT_MS = 180_000;
const CODEX_MCP_LIST_TIMEOUT_MS = 10_000;
// Plugins/apps add MCP servers; use trailing config overrides because --disable loses to user -c flags.
// Codex also reads the legacy connectors key for apps.
const CODEX_NO_PLUGIN_ARGS = [
  "--config",
  "features.connectors=false",
  "--config",
  "features.plugins=false",
  "--config",
  "features.apps=false",
] as const;
// Codex exec can still advertise request_user_input. Non-interactive Default mode rejects it.
const CODEX_NO_TOOL_FEATURES = [
  "shell_tool",
  "unified_exec",
  "view_image",
  "image_generation",
  "browser_use",
  "browser_use_external",
  "computer_use",
  "in_app_browser",
  "multi_agent",
  "tool_suggest",
  "goals",
  "sleep_tool",
  "code_mode_host",
  "skill_mcp_dependency_install",
  "request_permissions_tool",
  "agent_message_board",
  "js_repl",
  "shell_snapshot",
] as const;
const CodexMcpServers = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ name: Schema.String, enabled: Schema.Boolean })),
);
const decodeCodexMcpServers = Schema.decodeEffect(CodexMcpServers);

// mcp_servers={} merges instead of replacing; disable named entries and quote dotted names.
const codexMcpServersOff = (names: ReadonlyArray<string>): string | null =>
  names.length === 0
    ? null
    : `mcp_servers={${names.map((name) => `${JSON.stringify(name)}={enabled=false}`).join(",")}}`;
// Codex splits -c keys at the first "=" and on every dot, so only those names take a dotted flag.
const codexMcpServerOffFlags = (names: ReadonlyArray<string>) =>
  names.flatMap((name) =>
    name.includes(".") || name.includes("=")
      ? []
      : ["--config", `mcp_servers.${name}.enabled=false`],
  );
const encodeJsonString = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeJsonValue = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
type CodexTextGenerationSnapshot = Pick<ServerProvider, "models" | "version" | "installedVersion">;
type CodexOperation = TextGenerationOperations.Operation | "generateTeamFlowText";

interface CodexProcessRequest {
  readonly operation: CodexOperation;
  readonly cwd: string;
  readonly prompt: string;
  /** An encoded JSON Schema; undefined lets the model answer in plain text. */
  readonly schemaJson: string | undefined;
  readonly modelSelection: ModelSelection;
  readonly attachments?: TextGenerationOperations.Request<Schema.Top>["attachments"];
  readonly images?: TextGenerationOperations.Request<Schema.Top>["images"];
  readonly investigate?: TextGenerationOperations.Request<Schema.Top>["investigate"];
  readonly timeoutMs?: number | undefined;
  /** Run exactly the selected model and effort, failing instead of substituting either. */
  readonly exact?: boolean | undefined;
}

const CodexExecEvent = Schema.Struct({
  type: Schema.String,
  usage: Schema.optionalKey(
    Schema.Struct({
      input_tokens: Schema.optionalKey(Schema.Number),
      cached_input_tokens: Schema.optionalKey(Schema.Number),
      output_tokens: Schema.optionalKey(Schema.Number),
    }),
  ),
  message: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.Struct({ message: Schema.optionalKey(Schema.String) })),
});
const decodeCodexExecEvent = Schema.decodeUnknownOption(Schema.fromJsonString(CodexExecEvent));
const countOf = (value: number | undefined) =>
  value !== undefined && Number.isInteger(value) && value >= 0 ? value : undefined;

/** `codex exec --json` events: the turn's usage and any reported errors. */
function codexExecReport(stdout: string) {
  const events = stdout
    .split("\n")
    .flatMap((line) => Option.toArray(decodeCodexExecEvent(line.trim())));
  const usage = events.findLast((event) => event.type === "turn.completed")?.usage;
  const inputTokens = countOf(usage?.input_tokens);
  const cachedInputTokens = countOf(usage?.cached_input_tokens);
  const outputTokens = countOf(usage?.output_tokens);
  // Codex counts cached input inside input_tokens and reports no response count here.
  const counters = {
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(cachedInputTokens === undefined
      ? {}
      : {
          cachedInputTokens:
            inputTokens === undefined
              ? cachedInputTokens
              : Math.min(inputTokens, cachedInputTokens),
        }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
  };
  const complete =
    inputTokens !== undefined && cachedInputTokens !== undefined && outputTokens !== undefined;
  return {
    usage:
      Object.keys(counters).length === 0
        ? undefined
        : complete
          ? counters
          : { ...counters, partial: true },
    errors: events.flatMap((event) =>
      event.type === "error" && event.message
        ? [event.message]
        : event.type === "turn.failed" && event.error?.message
          ? [event.error.message]
          : [],
    ),
  };
}
// Codex's own snake_case feature names; Codex special-cases an ephemeral "thread_title".
const CODEX_THREAD_SOURCE = {
  generateThreadTitle: "thread_title",
  generateThreadActivity: "thread_activity",
  generateCommitMessage: "commit_message",
  generatePrContent: "pr_content",
  generateBranchName: "branch_name",
  generateReviewGuide: "review_guide",
  generateTranscriptionPostProcessing: "transcription_post_processing",
  generateTeamFlowProposal: "team_flow_proposal",
  generateTeamFlowText: "team_flow_text",
} as const satisfies Record<CodexOperation, string>;
// Without it `codex exec` tags these threads "user", like a user's own chat. Codex 0.150 added it.
const codexThreadSourceArgs = (
  snapshot: CodexTextGenerationSnapshot,
  operation: CodexOperation,
) => {
  const version =
    snapshot.installedVersion !== undefined ? snapshot.installedVersion : snapshot.version;
  return version != null &&
    parseSemver(version) !== null &&
    compareSemverVersions(version, "0.150.0") >= 0
    ? ["--thread-source", CODEX_THREAD_SOURCE[operation]]
    : [];
};
export const makeCodexTextGeneration = Effect.fn("makeCodexTextGeneration")(function* (
  codexConfig: CodexSettings,
  environment?: NodeJS.ProcessEnv,
  getSnapshot: Effect.Effect<CodexTextGenerationSnapshot> = Effect.succeed({
    models: [],
    version: null,
  }),
  resolveRuntime?: Effect.Effect<
    import("../provider/CodexManagedRuntime.ts").CodexEffectiveRuntime,
    import("@t3tools/contracts").ProviderSetupError,
    Scope.Scope
  >,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const serverConfig = yield* Effect.service(ServerConfig.ServerConfig);
  const resolvedEnvironment = environment ?? process.env;

  const readStreamAsString = <E>(
    operation: string,
    stream: Stream.Stream<Uint8Array, E>,
  ): Effect.Effect<string, TextGenerationError> =>
    stream.pipe(
      Stream.decodeText(),
      Stream.runFold(
        () => "",
        (acc, chunk) => acc + chunk,
      ),
      Effect.mapError((cause) =>
        normalizeCliError("codex", operation, cause, "Failed to collect process output"),
      ),
    );

  const removeTempFileDir = (filePath: string): Effect.Effect<void, never> =>
    fileSystem.remove(path.dirname(filePath), { recursive: true }).pipe(Effect.ignore);

  // Background fibers may inherit closed scopes that immediately reap temp files; write unscoped.
  const writeTempFile = (
    operation: string,
    prefix: string,
    content: string,
  ): Effect.Effect<string, TextGenerationError> =>
    fileSystem
      .makeTempFile({
        prefix: `t3code-${prefix}-${process.pid}-`,
      })
      .pipe(
        // Codex cannot open a path that runs through a symlinked temp directory (Arch's /tmp),
        // so hand it the resolved path.
        Effect.flatMap((filePath) =>
          fileSystem.realPath(filePath).pipe(Effect.orElseSucceed(() => filePath)),
        ),
        Effect.tap((filePath) =>
          fileSystem
            .writeFileString(filePath, content)
            .pipe(Effect.onError(() => removeTempFileDir(filePath))),
        ),
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation,
              detail: `Failed to write temp file`,
              cause,
            }),
        ),
      );

  const encodeJsonForOperation = (
    operation: CodexOperation,
    value: unknown,
  ): Effect.Effect<string, TextGenerationError> =>
    encodeJsonString(value).pipe(
      Effect.mapError(
        (cause) =>
          new TextGenerationError({
            operation,
            detail: "Failed to encode structured output schema.",
            cause,
          }),
      ),
    );

  const materializeImageAttachments = Effect.fn("materializeImageAttachments")(function* (
    attachments: TextGenerationOperations.Request<Schema.Top>["attachments"],
  ) {
    if (!attachments || attachments.length === 0) {
      return [];
    }

    const imagePaths: string[] = [];
    for (const attachment of attachments) {
      if (attachment.type !== "image") {
        continue;
      }

      const resolvedPath = resolveAttachmentPath({
        attachmentsDir: serverConfig.attachmentsDir,
        attachment,
      });
      if (!resolvedPath || !path.isAbsolute(resolvedPath)) {
        continue;
      }
      const fileInfo = yield* fileSystem.stat(resolvedPath).pipe(Effect.orElseSucceed(() => null));
      if (!fileInfo || fileInfo.type !== "File") {
        continue;
      }
      imagePaths.push(resolvedPath);
    }
    return imagePaths;
  });

  /** Writes a request's own images for `--image` under names the server picks. */
  const writeImageFiles = Effect.fn("writeImageFiles")(function* (
    operation: CodexOperation,
    directory: string,
    images: NonNullable<CodexProcessRequest["images"]>,
  ) {
    const imagePaths: string[] = [];
    for (const [index, image] of images.entries()) {
      const imagePath = path.join(
        directory,
        `image-${index + 1}${inferImageExtension({ mimeType: image.mimeType })}`,
      );
      yield* fileSystem.writeFile(imagePath, image.bytes).pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation,
              detail: "Failed to prepare the images.",
              cause,
            }),
        ),
      );
      imagePaths.push(imagePath);
    }
    return imagePaths;
  });

  // No override turns every MCP server off, so a run whose servers cannot be listed would leave
  // them able to act on the prompt; it fails instead.
  const listEnabledMcpServers = Effect.fn("listEnabledMcpServers")(function* (input: {
    readonly operation: CodexOperation;
    readonly binary: string;
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly launchArgs: ReadonlyArray<string>;
  }) {
    const failed = (reason: string, cause?: unknown) =>
      Effect.logWarning("codex mcp list failed; text generation stops", { reason }).pipe(
        Effect.andThen(
          Effect.fail(
            new TextGenerationError({
              operation: input.operation,
              detail: "Codex could not list its MCP servers to turn them off for this request.",
              ...(cause === undefined ? {} : { cause }),
            }),
          ),
        ),
      );
    const listed = yield* Effect.gen(function* () {
      const spawnCommand = yield* resolveSpawnCommand(
        input.binary,
        [...input.launchArgs, ...CODEX_NO_PLUGIN_ARGS, "mcp", "list", "--json"],
        { env: input.env },
      );
      const child = yield* commandSpawner.spawn(
        ChildProcess.make(spawnCommand.command, spawnCommand.args, {
          env: input.env,
          cwd: input.cwd,
          shell: spawnCommand.shell,
          forceKillAfter: "1 second",
        }),
      );
      const [stdout, , exitCode] = yield* Effect.all(
        [
          child.stdout.pipe(Stream.decodeText(), Stream.mkString),
          child.stderr.pipe(Stream.runDrain),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return { stdout, exitCode };
    }).pipe(
      Effect.scoped,
      Effect.timeoutOption(CODEX_MCP_LIST_TIMEOUT_MS),
      Effect.catch((cause) => failed("spawn", cause)),
    );
    if (Option.isNone(listed)) return yield* failed("timeout");
    if (listed.value.exitCode !== 0) return yield* failed("exit");
    const servers = yield* decodeCodexMcpServers(listed.value.stdout).pipe(
      Effect.catch((cause) => failed("decode", cause)),
    );
    return servers.filter((server) => server.enabled).map((server) => server.name);
  });

  const runCodexProcess = Effect.fn("runCodexProcess")(function* ({
    operation,
    cwd,
    prompt,
    schemaJson,
    modelSelection,
    attachments,
    images = [],
    investigate,
    timeoutMs,
    exact = false,
  }: CodexProcessRequest) {
    const imagePaths = yield* materializeImageAttachments(attachments);
    // A private folder of its own; Codex cannot open a path through a symlinked temp directory.
    const imageDirectory =
      images.length === 0
        ? undefined
        : yield* fileSystem
            .makeTempDirectory({ prefix: `t3code-codex-images-${process.pid}-` })
            .pipe(
              Effect.flatMap((directory) =>
                fileSystem.realPath(directory).pipe(Effect.orElseSucceed(() => directory)),
              ),
              Effect.mapError(
                (cause) =>
                  new TextGenerationError({
                    operation,
                    detail: "Failed to prepare the images.",
                    cause,
                  }),
              ),
            );
    const removeImageDirectory =
      imageDirectory === undefined
        ? Effect.void
        : fileSystem.remove(imageDirectory, { recursive: true }).pipe(Effect.ignore);
    const schemaPath =
      schemaJson === undefined
        ? undefined
        : yield* writeTempFile(operation, "codex-schema", schemaJson).pipe(
            Effect.onError(() => removeImageDirectory),
          );
    const removeSchemaFile = schemaPath === undefined ? Effect.void : removeTempFileDir(schemaPath);
    const outputPath = yield* writeTempFile(operation, "codex-output", "").pipe(
      Effect.onError(() => Effect.all([removeSchemaFile, removeImageDirectory])),
    );

    const runCodexCommand = Effect.fn("runCodexJson.runCodexCommand")(function* (
      imageFilePaths: ReadonlyArray<string>,
    ) {
      const resolved = resolveRuntime
        ? yield* resolveRuntime.pipe(
            Effect.mapError(
              (cause) => new TextGenerationError({ operation, detail: cause.detail }),
            ),
          )
        : undefined;
      const effectiveConfig = resolved?.config ?? codexConfig;
      const effectiveEnvironment = resolved?.environment ?? resolvedEnvironment;
      const snapshot = yield* getSnapshot;
      const models = snapshot.models;
      const requestedModel = modelSelection.model;
      const listed = models.filter((candidate) => !candidate.isCustom);
      // An unlisted slug is one this account can't run, e.g. gpt-6-luna on a ChatGPT login.
      const requestedFamily = codexModelFamily(requestedModel);
      const matchedModel =
        models.find((candidate) => candidate.slug === requestedModel)?.slug ??
        // Managed snapshots omit configured custom models; send those as requested.
        readCustomModelEntries(codexConfig.customModels).find(
          (entry) => entry.slug === requestedModel,
        )?.slug ??
        listed.find((candidate) => codexModelFamily(candidate.slug) === requestedFamily)?.slug;
      const model =
        matchedModel ??
        listed.find((candidate) => candidate.isDefault)?.slug ??
        listed.find((candidate) => !candidate.isLegacy)?.slug ??
        listed[0]?.slug ??
        requestedModel;
      // The selection's options were chosen for the requested model and may not fit a fallback.
      const fellBack = matchedModel === undefined && model !== requestedModel;
      if (exact && fellBack) {
        return yield* new TextGenerationError({
          operation,
          detail: `Codex does not offer ${requestedModel} on this account. Choose another model.`,
        });
      }
      const launchArgs = resolveCodexLaunchArgs(effectiveConfig.launchArgs, effectiveEnvironment);
      // An exact run without a chosen effort keeps Codex's own default, as a chat turn would.
      const reasoningEffort =
        (fellBack
          ? undefined
          : getModelSelectionStringOptionValue(modelSelection, "reasoningEffort")) ??
        (exact ? undefined : DEFAULT_TEXT_GENERATION_REASONING_EFFORT);
      const serviceTier =
        resolved || fellBack ? undefined : getCodexServiceTierOptionValue(modelSelection);
      const binary = effectiveConfig.binaryPath || "codex";
      const env = {
        ...codexAppServerEnvironment(effectiveEnvironment),
        ...(effectiveConfig.homePath
          ? {
              CODEX_HOME: expandHomePath(
                effectiveConfig.homePath,
                yield* HostProcess.HomeDirectory,
              ),
            }
          : {}),
      };
      const enabledMcpServers = yield* listEnabledMcpServers({
        operation,
        binary,
        cwd,
        env,
        launchArgs: codexMcpListLaunchArgs(launchArgs),
      });
      const mcpServersOff = codexMcpServersOff(enabledMcpServers);
      const execLaunchArgs = codexExecLaunchArgs(launchArgs);
      // A user's daybreak=true fails models without Daybreak. Strict config rejects the key
      // before Codex 0.161. Probe the executable because discovery may predate a CLI replacement.
      // Unknown versions leave the key unset.
      const strictConfig = execLaunchArgs.includes("--strict-config");
      const strictConfigVersion = strictConfig
        ? yield* probeCodexCliVersion({ binaryPath: binary, cwd, environment: env }).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, commandSpawner),
          )
        : null;
      const disableDaybreak =
        !strictConfig ||
        (strictConfigVersion != null &&
          parseSemver(strictConfigVersion) !== null &&
          compareSemverVersions(strictConfigVersion, "0.161.0") >= 0);
      // A launch-arg mcp_servers={...} table replaces ours and can re-enable dotted names.
      const launchArgsSetMcpTable = execLaunchArgs.some((arg) => /\bmcp_servers\s*=/.test(arg));
      const spawnCommand = yield* resolveSpawnCommand(
        binary,
        [
          "exec",
          // Before launch args: a later table would replace servers their -c flags define.
          ...(mcpServersOff ? ["--config", mcpServersOff] : []),
          ...execLaunchArgs,
          // A user's MCP server could act on the text-generation prompt.
          ...CODEX_NO_PLUGIN_ARGS,
          ...(mcpServersOff && launchArgsSetMcpTable ? ["--config", mcpServersOff] : []),
          // After launch args, so a launch arg's enabled=true cannot turn a server back on.
          ...codexMcpServerOffFlags(enabledMcpServers),
          "--ephemeral",
          ...codexThreadSourceArgs(snapshot, operation),
          "--skip-git-repo-check",
          "-s",
          "read-only",
          "--model",
          model,
          ...(reasoningEffort === undefined
            ? []
            : ["--config", `model_reasoning_effort="${reasoningEffort}"`]),
          // Current Codex gives hooks precedence over the historical codex_hooks alias.
          "--config",
          "features.codex_hooks=false",
          "--config",
          "features.hooks=false",
          ...(disableDaybreak ? ["--config", "daybreak=false"] : []),
          ...(operation === "generateTeamFlowProposal" || operation === "generateTeamFlowText"
            ? [
                ...CODEX_NO_TOOL_FEATURES.flatMap((feature) => [
                  "--config",
                  `features.${feature}=false`,
                ]),
                // A CLI that rejects these settings must fail before it sees the draft.
                "--config",
                'web_search="disabled"',
                "--config",
                'approval_policy="never"',
                // Codex still loads global AGENTS.md from the same home that holds its sign-in.
                "--config",
                "project_doc_max_bytes=0",
                "--config",
                'developer_instructions=""',
                "--config",
                "features.memories=false",
              ]
            : []),
          ...(serviceTier ? ["--config", `service_tier="${serviceTier}"`] : []),
          ...(schemaPath === undefined ? [] : ["--output-schema", schemaPath]),
          // Events carry the turn's usage and let the editor distinguish progress from a stall.
          ...(operation === "generateTeamFlowText" || operation === "generateTeamFlowProposal"
            ? ["--json"]
            : []),
          // `--image` takes several values; a flag after it keeps the prompt's "-" out of them.
          ...[...imagePaths, ...imageFilePaths].flatMap((imagePath) => ["--image", imagePath]),
          "--output-last-message",
          outputPath,
          "-",
        ],
        { env: effectiveEnvironment },
      );
      const command = ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        env,
        cwd,
        shell: spawnCommand.shell,
        stdin: {
          stream: Stream.encodeText(Stream.make(prompt)),
        },
        forceKillAfter: "1 second",
      });

      const child = yield* commandSpawner
        .spawn(command)
        .pipe(
          Effect.mapError((cause) =>
            normalizeCliError("codex", operation, cause, "Failed to spawn Codex CLI process"),
          ),
        );

      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          operation === "generateTeamFlowProposal"
            ? readTeamFlowProposalOutput("codex", child.stdout)
            : readStreamAsString(operation, child.stdout),
          readStreamAsString(operation, child.stderr),
          child.exitCode.pipe(
            Effect.mapError((cause) =>
              normalizeCliError("codex", operation, cause, "Failed to read Codex CLI exit code"),
            ),
          ),
        ],
        { concurrency: "unbounded" },
      );

      if (exitCode !== 0) {
        const stderrDetail = stderr.trim();
        // JSON events carry the model's words; only their errors may reach the detail.
        const stdoutDetail =
          operation === "generateTeamFlowText" || operation === "generateTeamFlowProposal"
            ? codexExecReport(stdout).errors.join("\n").trim()
            : stdout.trim();
        const detail = stderrDetail.length > 0 ? stderrDetail : stdoutDetail;
        return yield* new TextGenerationError({
          operation,
          detail:
            detail.length > 0
              ? `Codex CLI command failed: ${detail}`
              : `Codex CLI command failed with code ${exitCode}.`,
        });
      }
      return stdout;
    });

    const cleanup = Effect.all(
      [removeSchemaFile, removeTempFileDir(outputPath), removeImageDirectory],
      { concurrency: "unbounded" },
    ).pipe(Effect.asVoid);

    return yield* Effect.gen(function* () {
      const imageFilePaths =
        imageDirectory === undefined
          ? []
          : yield* writeImageFiles(operation, imageDirectory, images);
      const stdout = yield* runCodexCommand(imageFilePaths).pipe(
        Effect.scoped,
        Effect.timeoutOption(investigate?.timeoutMs ?? timeoutMs ?? CODEX_TIMEOUT_MS),
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail(
                new TextGenerationError({ operation, detail: "Codex CLI request timed out." }),
              ),
            onSome: Effect.succeed,
          }),
        ),
      );

      const lastMessage = yield* fileSystem.readFileString(outputPath).pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation,
              detail: "Failed to read Codex output file.",
              cause,
            }),
        ),
      );
      return { lastMessage, stdout };
    }).pipe(Effect.ensuring(cleanup));
  });

  const runCodexJson = Effect.fn("runCodexJson")(function* <S extends Schema.Top>(
    request: TextGenerationOperations.Request<S>,
  ): Effect.fn.Return<S["Type"], TextGenerationError, S["DecodingServices"]> {
    const { operation, outputSchema: outputSchemaJson } = request;
    const schemaJson = yield* encodeJsonForOperation(
      operation,
      toJsonSchemaObject(outputSchemaJson),
    );
    const { lastMessage } = yield* runCodexProcess({ ...request, schemaJson });
    const decodeOutput = Schema.decodeEffect(Schema.fromJsonString(outputSchemaJson));
    return yield* decodeOutput(lastMessage).pipe(
      Effect.catchTags({
        SchemaError: (cause) =>
          Effect.fail(
            new TextGenerationError({
              operation,
              detail: "Codex returned invalid structured output.",
              cause,
            }),
          ),
      }),
    );
  });

  const generateTeamFlowText: NonNullable<ProviderTextGeneration["generateTeamFlowText"]> =
    Effect.fn("CodexTextGeneration.generateTeamFlowText")(function* (input) {
      const schemaJson = yield* TextGenerationOperations.teamFlowTextSchemaJson(input.outputSchema);
      const { lastMessage, stdout } = yield* runCodexProcess({
        operation: "generateTeamFlowText",
        cwd: input.cwd,
        prompt: input.prompt,
        schemaJson,
        modelSelection: input.modelSelection,
        timeoutMs: input.timeoutMs,
        exact: true,
      });
      const text =
        schemaJson === undefined
          ? yield* TextGenerationOperations.teamFlowTextReply("Codex", { text: lastMessage })
          : yield* decodeJsonValue(lastMessage).pipe(
              Effect.orElseSucceed(() => undefined),
              Effect.flatMap((structured) =>
                TextGenerationOperations.teamFlowTextReply("Codex", { structured }),
              ),
            );
      const { usage } = codexExecReport(stdout);
      return usage === undefined ? { text } : { text, usage };
    });

  return {
    ...TextGenerationOperations.fromRunner("CodexTextGeneration", runCodexJson, {
      enforcesOutputSchema: true,
      toolFree: true,
    }),
    generateTeamFlowText,
  } satisfies ProviderTextGeneration;
});
