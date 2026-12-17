import type {
  BranchNamingOptions,
  ChatAttachment,
  ModelSelection,
  OrchestrationV2ThreadActivityPhase,
  ProjectId,
  PullRequestReviewGuide,
  TextGenerationError,
} from "@t3tools/contracts";
import type * as Duration from "effect/Duration";
import type * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";

import type { TextGenerationPolicy } from "./textGenerationPolicy.ts";
import type { ChangeProducer, ThreadTitleForkSource } from "./textGenerationPrompts.ts";

export interface CommitMessageGenerationInput {
  cwd: string;
  branch: string | null;
  stagedSummary: string;
  stagedPatch: string;
  includeBranch?: boolean;
  policy?: TextGenerationPolicy | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
}

export interface CommitMessageGenerationResult {
  subject: string;
  body: string;
  branch?: string | undefined;
}

export interface PrContentGenerationInput {
  cwd: string;
  baseBranch: string;
  headBranch: string;
  commitSummary: string;
  diffSummary: string;
  diffPatch: string;
  changeRequestTemplate?: string | undefined;
  threadContext?: string | undefined;
  producedBy?: ReadonlyArray<ChangeProducer> | undefined;
  policy?: TextGenerationPolicy | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
}

export interface PrContentGenerationResult {
  title: string;
  body: string;
}

export interface BranchNameGenerationInput {
  naming?: BranchNamingOptions | undefined;
  cwd: string;
  message: string;
  attachments?: ReadonlyArray<ChatAttachment> | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
  /** How long to wait for the model's answer once the provider is ready, not for it to start. */
  responseTimeout?: `${number} ${Duration.Unit}` | undefined;
}

export interface BranchNameGenerationResult {
  branch: string;
}

export interface ThreadTitleGenerationInput {
  linkedContext?: string | undefined;
  cwd: string;
  message: string;
  projectTitle?: string | undefined;
  previousTitle?: string | undefined;
  forkSource?: ThreadTitleForkSource | undefined;
  attachments?: ReadonlyArray<ChatAttachment> | undefined;
  instructions?: string | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
}

export interface ThreadTitleGenerationResult {
  title: string;
  needsRefinement?: boolean | undefined;
}

export interface ThreadActivityGenerationInput {
  cwd: string;
  digest: string;
  previous: { phase: OrchestrationV2ThreadActivityPhase; label: string } | null;
  modelSelection: ModelSelection;
}

export interface ThreadActivityGenerationResult {
  phase: OrchestrationV2ThreadActivityPhase;
  label: string;
}

export interface ReviewGuideStackLayer {
  readonly number: number;
  readonly title: string | null;
  readonly headSha: string | null;
  readonly state: "open" | "closed" | "merged";
}

export interface ReviewGuideGenerationInput {
  /** A scratch checkout of the pull request's head. */
  cwd: string;
  /** The project folder the checkout was made from; the user's own relative paths resolve here. */
  projectCwd: string;
  number: number;
  title: string;
  description: string;
  baseBranch: string;
  baseCommit: string;
  settledReview: string;
  instructions?: string | undefined;
  stack?: ReadonlyArray<ReviewGuideStackLayer> | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
}

export type ReviewGuideGenerationResult = Omit<
  PullRequestReviewGuide,
  "headSha" | "generatedAt" | "modelSelection"
>;

export interface TranscriptionPostProcessingInput {
  cwd: string;
  prompt: string;
  modelSelection: ModelSelection;
}

export interface TranscriptionPostProcessingResult {
  transcription: string;
}

/** An image the server decoded and checked; its type comes from its bytes, never from a client. */
export interface TextGenerationImage {
  readonly mimeType: string;
  readonly bytes: Uint8Array;
}

export interface TeamFlowProposalGenerationInput {
  /** An empty folder: the assistant reads nothing of the project. */
  cwd: string;
  prompt: string;
  modelSelection: ModelSelection;
  timeoutMs?: number | undefined;
  /** Shown to the model as images; a model that cannot read them fails the request. */
  images?: ReadonlyArray<TextGenerationImage> | undefined;
}

/** `graph` contains a JSON Patch or a complete JSON team. An empty string is an answer only. */
export interface TeamFlowProposalGenerationResult {
  explanation: string;
  graph: string;
}

export interface TeamFlowTextGenerationInput extends Omit<
  TeamFlowProposalGenerationInput,
  "images"
> {
  /** A JSON Schema whose root is an object; absent asks for a plain-text reply. */
  outputSchema?: Readonly<Record<string, Schema.Json>> | undefined;
}

/**
 * What the provider reported; an absent counter is unknown, never zero. Input counts cache
 * reads and writes, so the cache counters are parts of it, not additions to it.
 */
export interface TeamFlowTextUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  cacheCreationTokens?: number;
  /** Model responses, each counted once. */
  requests?: number;
  /** The provider reported less than the whole request. */
  partial?: boolean;
}

/** With an output schema, `text` is the reply object as a JSON string. */
export interface TeamFlowTextGenerationResult {
  text: string;
  usage?: TeamFlowTextUsage;
}

export interface ProviderTextGeneration {
  /**
   * Present only where the provider answers with every tool turned off, which an editor
   * assistant needs: its prompt carries text from runs and imported files.
   */
  readonly generateTeamFlowProposal?: (
    input: TeamFlowProposalGenerationInput,
  ) => Effect.Effect<TeamFlowProposalGenerationResult, TextGenerationError>;

  /**
   * One tool-free reply from exactly the selected model, for a team step that only writes text.
   * Present only where generateTeamFlowProposal is; it never falls back to another model.
   */
  readonly generateTeamFlowText?: (
    input: TeamFlowTextGenerationInput,
  ) => Effect.Effect<TeamFlowTextGenerationResult, TextGenerationError>;

  readonly generateTranscriptionPostProcessing: (
    input: TranscriptionPostProcessingInput,
  ) => Effect.Effect<TranscriptionPostProcessingResult, TextGenerationError>;

  readonly generateCommitMessage: (
    input: CommitMessageGenerationInput,
  ) => Effect.Effect<CommitMessageGenerationResult, TextGenerationError>;

  readonly generatePrContent: (
    input: PrContentGenerationInput,
  ) => Effect.Effect<PrContentGenerationResult, TextGenerationError>;

  readonly generateBranchName: (
    input: BranchNameGenerationInput,
  ) => Effect.Effect<BranchNameGenerationResult, TextGenerationError>;

  readonly generateThreadTitle: (
    input: ThreadTitleGenerationInput,
  ) => Effect.Effect<ThreadTitleGenerationResult, TextGenerationError>;

  readonly generateReviewGuide: (
    input: ReviewGuideGenerationInput,
  ) => Effect.Effect<ReviewGuideGenerationResult, TextGenerationError>;

  readonly generateThreadActivity: (
    input: ThreadActivityGenerationInput,
  ) => Effect.Effect<ThreadActivityGenerationResult, TextGenerationError>;
}
