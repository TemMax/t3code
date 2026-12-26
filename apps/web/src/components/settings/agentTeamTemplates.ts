import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestratorMcpTaskRole } from "@t3tools/contracts/agentTeam";
import { createModelSelection } from "@t3tools/shared/model";
import { msg } from "gt-react";

import { isProviderInstancePickerReady, type ProviderInstanceEntry } from "../../providerInstances";

export interface AgentTeamTemplateMember {
  readonly role: OrchestratorMcpTaskRole;
  /** A Claude model by its exact id. */
  readonly model: string;
  readonly effort: string;
  readonly useWhen: string;
  readonly instructions: string;
}

export interface AgentTeamTemplate {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly members: ReadonlyArray<AgentTeamTemplateMember>;
}

/** Starting points for the team editor. Nothing is saved until the user creates the team. */
export const AGENT_TEAM_TEMPLATES: ReadonlyArray<AgentTeamTemplate> = [
  {
    id: "implement-spec",
    name: msg("Implement a spec"),
    description: msg("Look up what's missing, make the change, review it."),
    members: [
      {
        role: "research",
        model: "claude-haiku-5-5",
        effort: "medium",
        useWhen: "For one narrow question about the code or its docs.",
        instructions:
          "Answer only the question you were given. Name the files and lines that show the answer. Don't change files.",
      },
      {
        role: "implementation",
        model: "claude-sonnet-5-5",
        effort: "high",
        useWhen: "For a change with a clear scope and a known result.",
        instructions:
          "Make only the change you were asked for and run its checks. Report what you changed and what you didn't verify.",
      },
      {
        role: "review",
        model: "claude-opus-5-5",
        effort: "high",
        useWhen: "After a change is finished, to review the latest diff.",
        instructions:
          "Compare the latest diff with the request. For each issue, name the file and line and show how it fails. Don't change files.",
      },
    ],
  },
  {
    id: "complex-debugging",
    name: msg("Complex debugging"),
    description: msg("Trace the cause, reproduce and fix it, review with fresh eyes."),
    members: [
      {
        role: "research",
        model: "claude-sonnet-5-5",
        effort: "medium",
        useWhen: "To trace the call chain from the symptom to its cause.",
        instructions:
          "Follow the calls from the symptom to where they go wrong. Name the file and line of each step, and say what is a guess. Don't change files.",
      },
      {
        role: "implementation",
        model: "claude-opus-5-5",
        effort: "high",
        useWhen: "When there is a likely cause to confirm and fix.",
        instructions:
          "Reproduce the problem before you change anything. Make the smallest fix, then show the same check failing before it and passing after it.",
      },
      {
        role: "review",
        model: "claude-opus-5-5",
        effort: "high",
        useWhen: "After every fix, for a fresh look at the latest diff.",
        instructions:
          "Review the latest diff against the original problem independently. Check that the fix removes the cause, and give concrete evidence for each finding. Don't change files.",
      },
    ],
  },
];

/**
 * A template's model where exactly one ready Claude account offers it with that effort. Anything
 * else is null, so the user chooses instead of getting a substitute.
 */
export function templateModelSelection(
  { model, effort }: Pick<AgentTeamTemplateMember, "model" | "effort">,
  entries: ReadonlyArray<ProviderInstanceEntry>,
): ModelSelection | null {
  const offering = entries.filter(
    (entry) =>
      entry.driverKind === "claudeAgent" &&
      isProviderInstancePickerReady(entry) &&
      entry.models
        .find((candidate) => candidate.slug === model)
        ?.capabilities?.optionDescriptors?.some(
          (descriptor) =>
            descriptor.id === "effort" &&
            descriptor.type === "select" &&
            descriptor.options.some((option) => option.id === effort),
        ),
  );
  return offering.length === 1
    ? createModelSelection(offering[0]!.instanceId, model, [{ id: "effort", value: effort }])
    : null;
}
