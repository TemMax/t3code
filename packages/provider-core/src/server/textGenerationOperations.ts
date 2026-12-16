import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  type ChatAttachment,
  type ModelSelection,
  TextGenerationError,
  type TurnTokenUsage,
} from "@t3tools/contracts";
import { formatGeneratedBranchName, sanitizeFeatureBranchName } from "@t3tools/shared/git";
import { extractJsonObject } from "@t3tools/shared/schemaJson";

import type {
  ProviderTextGeneration,
  TextGenerationImage,
  TeamFlowTextGenerationInput,
  TeamFlowTextUsage,
} from "./textGeneration.ts";
import {
  buildBranchNamePrompt,
  buildCommitMessagePrompt,
  buildPrContentPrompt,
  buildReviewGuidePrompt,
  buildThreadActivityPrompt,
  buildThreadTitlePrompt,
  sanitizeThreadActivityLabel,
} from "./textGenerationPrompts.ts";
import {
  sanitizeCommitSubject,
  sanitizePrTitle,
  sanitizeThreadTitle,
} from "./textGenerationUtils.ts";

export const TranscriptionPostProcessingOutput = Schema.Struct({ transcription: Schema.String });

// The graph travels as a string: strict structured output rejects the graph schema's optional keys.
export const TeamFlowProposalOutput = Schema.Struct({
  explanation: Schema.String,
  graph: Schema.String,
});

const TEAM_FLOW_PROPOSAL_JSON_REPLY_INSTRUCTION =
  'Return only a JSON object with an "explanation" string and a "graph" string. Do not include Markdown fences or commentary.';

// Only for runners that decode JSON from plain text: with an enforced schema, also asking for
// a JSON object makes some models put a JSON string inside the "transcription" field.
const TRANSCRIPTION_JSON_REPLY_INSTRUCTION =
  'Return only a JSON object with a single "transcription" string containing the cleaned transcript. This response format overrides any output-format instructions above. Do not include Markdown fences or commentary.';

// Team flow text replies take a JSON Schema document or none, so they skip the generic runner.
export type Operation = Exclude<keyof ProviderTextGeneration, "generateTeamFlowText">;

const TEAM_FLOW_TEXT_SCHEMA_MAX_CHARS = 32_000;
const encodeJsonValue = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const isJsonObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The output schema as the JSON a CLI takes; undefined asks for plain text. */
export const teamFlowTextSchemaJson = Effect.fn("teamFlowTextSchemaJson")(function* (
  schema: TeamFlowTextGenerationInput["outputSchema"],
) {
  if (schema === undefined) return undefined;
  const invalid = (detail: string) =>
    new TextGenerationError({ operation: "generateTeamFlowText", detail });
  if (schema.type !== "object") {
    return yield* invalid("The reply schema must describe a JSON object.");
  }
  const json = yield* encodeJsonValue(schema).pipe(
    Effect.mapError(() => invalid("The reply schema is not valid JSON.")),
  );
  if (json.length > TEAM_FLOW_TEXT_SCHEMA_MAX_CHARS) {
    return yield* invalid("The reply schema is too large.");
  }
  return json;
});

/**
 * The reply as `text`: the structured object re-encoded as JSON when a schema was given,
 * otherwise the trimmed plain text. An empty or non-object reply fails rather than passing on.
 */
export const teamFlowTextReply = Effect.fn("teamFlowTextReply")(function* (
  provider: string,
  reply: { readonly structured: unknown } | { readonly text: unknown },
) {
  const failed = (detail: string) =>
    new TextGenerationError({ operation: "generateTeamFlowText", detail });
  if ("structured" in reply) {
    if (!isJsonObject(reply.structured)) {
      return yield* failed(`${provider} returned invalid structured output.`);
    }
    return yield* encodeJsonValue(reply.structured).pipe(
      Effect.mapError(() => failed(`${provider} returned invalid structured output.`)),
    );
  }
  const text = typeof reply.text === "string" ? reply.text.trim() : "";
  if (text.length === 0) return yield* failed(`${provider} returned an empty reply.`);
  return text;
});

/** Keeps every unknown counter unknown; undefined when the provider reported nothing. */
export function teamFlowTextUsage(usage: TurnTokenUsage): TeamFlowTextUsage | undefined {
  const counters = {
    ...(usage.inputTokens === undefined ? {} : { inputTokens: usage.inputTokens }),
    ...(usage.outputTokens === undefined ? {} : { outputTokens: usage.outputTokens }),
    ...(usage.cachedInputTokens === undefined
      ? {}
      : { cachedInputTokens: usage.cachedInputTokens }),
    ...(usage.cacheCreationTokens === undefined
      ? {}
      : { cacheCreationTokens: usage.cacheCreationTokens }),
    ...(usage.requests === undefined ? {} : { requests: usage.requests }),
  };
  if (Object.keys(counters).length === 0) return undefined;
  return usage.usageStatus === "complete" ? counters : { ...counters, partial: true };
}

export interface Request<S extends Schema.Top> {
  readonly operation: Operation;
  readonly cwd: string;
  readonly prompt: string;
  readonly outputSchema: S;
  readonly modelSelection: ModelSelection;
  readonly attachments?: ReadonlyArray<ChatAttachment> | undefined;
  /** Images held in memory; unlike stored attachments, a runner never answers without them. */
  readonly images?: ReadonlyArray<TextGenerationImage> | undefined;
  /** Bounds the model's answer; a runner that times it itself excludes its provider's startup. */
  readonly responseTimeout?: `${number} ${Duration.Unit}` | undefined;
  /** Investigate cwd with read-only tools across turns; fail if the runner cannot guarantee read-only access. */
  readonly investigate?:
    | {
        readonly timeoutMs: number;
        /** cwd holds the content under review; paths the user configured resolve here instead. */
        readonly projectCwd: string;
      }
    | undefined;
  readonly timeoutMs?: number | undefined;
}

const INVESTIGATION_TIMEOUT_MS = 15 * 60_000;
const THREAD_ACTIVITY_TIMEOUT_MS = 45_000;

export const investigationUnsupported = (operation: Operation, provider: string) =>
  new TextGenerationError({
    operation,
    detail: `${provider} cannot investigate a checkout read-only. Choose another review guide model, or source control writer model when none is set.`,
  });

export type Runner = <S extends Schema.Top>(
  request: Request<S>,
) => Effect.Effect<S["Type"], TextGenerationError, S["DecodingServices"]>;

export const withoutInvestigation =
  (provider: string, run: Runner): Runner =>
  (request) =>
    request.investigate
      ? Effect.fail(investigationUnsupported(request.operation, provider))
      : run(request);

export const timeoutResponse =
  (request: Pick<Request<Schema.Top>, "operation" | "responseTimeout">) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | TextGenerationError, R> => {
    const duration = request.responseTimeout;
    return duration === undefined
      ? effect
      : effect.pipe(
          Effect.timeoutOrElse({
            duration,
            orElse: () =>
              Effect.fail(
                new TextGenerationError({
                  operation: request.operation,
                  detail: `Timed out after ${duration}.`,
                }),
              ),
          }),
        );
  };

export const decodeJsonReply = <S extends Schema.Top>(
  request: Pick<Request<S>, "operation" | "outputSchema">,
  provider: string,
  text: string,
) => {
  const decodeOutput = Schema.decodeEffect(Schema.fromJsonString(request.outputSchema));
  return decodeOutput(extractJsonObject(text)).pipe(
    Effect.mapError(
      (cause) =>
        new TextGenerationError({
          operation: request.operation,
          detail: `${provider} returned invalid structured output.`,
          cause,
        }),
    ),
  );
};

export const generatedThreadTitle = (raw: string) => {
  const title = sanitizeThreadTitle(raw);
  // Some models echo the output schema's key instead of a title.
  return title.toLowerCase() === "title"
    ? Effect.fail(
        new TextGenerationError({
          operation: "generateThreadTitle",
          detail: 'The model returned the placeholder title "title".',
        }),
      )
    : Effect.succeed(title);
};

export function fromRunner(
  name: string,
  runner: Runner,
  options?: {
    readonly timesResponse?: boolean;
    /** The runner makes the model reply in `outputSchema`, so prompts need not ask for JSON. */
    readonly enforcesOutputSchema?: boolean;
    /** Outside investigations the model gets no tools at all, not even read-only ones. */
    readonly toolFree?: boolean;
  },
): ProviderTextGeneration {
  const run: Runner = options?.timesResponse
    ? runner
    : (request) => runner(request).pipe(timeoutResponse(request));

  const generateCommitMessage: ProviderTextGeneration["generateCommitMessage"] = Effect.fn(
    `${name}.generateCommitMessage`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateCommitMessage",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildCommitMessagePrompt({
        branch: input.branch,
        stagedSummary: input.stagedSummary,
        stagedPatch: input.stagedPatch,
        includeBranch: input.includeBranch === true,
        policy: input.policy,
      }),
    });
    return {
      subject: sanitizeCommitSubject(generated.subject),
      body: generated.body.trim(),
      ...("branch" in generated && typeof generated.branch === "string"
        ? { branch: sanitizeFeatureBranchName(generated.branch) }
        : {}),
    };
  });

  const generatePrContent: ProviderTextGeneration["generatePrContent"] = Effect.fn(
    `${name}.generatePrContent`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generatePrContent",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildPrContentPrompt({
        baseBranch: input.baseBranch,
        headBranch: input.headBranch,
        commitSummary: input.commitSummary,
        diffSummary: input.diffSummary,
        diffPatch: input.diffPatch,
        policy: input.policy,
        changeRequestTemplate: input.changeRequestTemplate,
        threadContext: input.threadContext,
        producedBy: input.producedBy,
      }),
    });
    return { title: sanitizePrTitle(generated.title), body: generated.body.trim() };
  });

  const generateBranchName: ProviderTextGeneration["generateBranchName"] = Effect.fn(
    `${name}.generateBranchName`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateBranchName",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      attachments: input.attachments,
      responseTimeout: input.responseTimeout,
      ...buildBranchNamePrompt({
        message: input.message,
        attachments: input.attachments,
        naming: input.naming,
      }),
    });
    return { branch: formatGeneratedBranchName(generated.branch, input.naming) };
  });

  const generateThreadTitle: ProviderTextGeneration["generateThreadTitle"] = Effect.fn(
    `${name}.generateThreadTitle`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateThreadTitle",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      attachments: input.attachments,
      ...buildThreadTitlePrompt({
        message: input.message,
        projectTitle: input.projectTitle,
        previousTitle: input.previousTitle,
        forkSource: input.forkSource,
        linkedContext: input.linkedContext,
        attachments: input.attachments,
        instructions: input.instructions,
      }),
    });
    return {
      title: yield* generatedThreadTitle(generated.title),
      ...(generated.needsRefinement ? { needsRefinement: true } : {}),
    };
  });

  const generateTranscriptionPostProcessing: ProviderTextGeneration["generateTranscriptionPostProcessing"] =
    Effect.fn(`${name}.generateTranscriptionPostProcessing`)(function* (input) {
      return yield* run({
        operation: "generateTranscriptionPostProcessing",
        cwd: input.cwd,
        prompt: options?.enforcesOutputSchema
          ? input.prompt
          : `${input.prompt}\n\n${TRANSCRIPTION_JSON_REPLY_INSTRUCTION}`,
        outputSchema: TranscriptionPostProcessingOutput,
        modelSelection: input.modelSelection,
      });
    });

  const generateReviewGuide: ProviderTextGeneration["generateReviewGuide"] = Effect.fn(
    `${name}.generateReviewGuide`,
  )(function* (input) {
    return yield* run({
      operation: "generateReviewGuide",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      investigate: { timeoutMs: INVESTIGATION_TIMEOUT_MS, projectCwd: input.projectCwd },
      ...buildReviewGuidePrompt(input),
    });
  });

  const generateThreadActivity: ProviderTextGeneration["generateThreadActivity"] = Effect.fn(
    `${name}.generateThreadActivity`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateThreadActivity",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      timeoutMs: THREAD_ACTIVITY_TIMEOUT_MS,
      ...buildThreadActivityPrompt(input),
    });
    const label = sanitizeThreadActivityLabel(generated.label);
    if (label === null) {
      return yield* new TextGenerationError({
        operation: "generateThreadActivity",
        detail: "empty activity label",
      });
    }
    return { phase: generated.phase, label };
  });

  const generateTeamFlowProposal: ProviderTextGeneration["generateTeamFlowProposal"] = Effect.fn(
    `${name}.generateTeamFlowProposal`,
  )(function* (input) {
    return yield* run({
      operation: "generateTeamFlowProposal",
      cwd: input.cwd,
      prompt: options?.enforcesOutputSchema
        ? input.prompt
        : `${input.prompt}\n\n${TEAM_FLOW_PROPOSAL_JSON_REPLY_INSTRUCTION}`,
      outputSchema: TeamFlowProposalOutput,
      modelSelection: input.modelSelection,
      timeoutMs: input.timeoutMs,
      images: input.images,
    });
  });

  return {
    ...(options?.toolFree ? { generateTeamFlowProposal } : {}),
    generateCommitMessage,
    generatePrContent,
    generateBranchName,
    generateThreadTitle,
    generateReviewGuide,
    generateThreadActivity,
    generateTranscriptionPostProcessing,
  } satisfies ProviderTextGeneration;
}
