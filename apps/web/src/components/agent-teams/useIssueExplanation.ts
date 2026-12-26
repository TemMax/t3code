import type { TeamFlowIssue } from "@t3tools/contracts/teamFlow";
import { useGT } from "gt-react";

import type { PlacementProblem } from "./teamFlowEditor.logic";

/** What a validation problem means, in the person's language; the server's message is English. */
export function useIssueExplanation() {
  const gt = useGT();
  return ({ code, path }: TeamFlowIssue): string => {
    switch (code) {
      case "too-large":
        return gt`The team is too large. Remove steps or shorten long texts.`;
      case "duplicate-id":
        return gt`Two parts of the team share a name or id, or a connection is there twice.`;
      case "missing-reference":
        return gt`It points to an agent, step, field or subflow that isn't in the team.`;
      case "entry":
        return gt`A graph starts from exactly one start step.`;
      case "unreachable":
        return gt`Nothing leads to this step, so it never runs.`;
      case "cycle":
        return gt`Steps loop with no limit. Go back with a return connection instead.`;
      case "route":
        if (/(?:^|\.)nodes\.[^.]+\.match$/.test(path))
          return gt`A message that starts with / is a provider command and never starts a team. Use a plain first word in the condition, such as ship.`;
        return gt`A router needs two or more branches with different labels, and every step needs one way on without a condition.`;
      case "edge":
        return gt`This connection isn't allowed between these steps.`;
      case "limit":
        return gt`Return, consult and delegate connections need a limit; next connections have none.`;
      case "context":
        if (/(?:^|\.)nodes\.[^.]+\.sourceStepId$/.test(path))
          return gt`Two steps continue the same session. Choose a different source or start a fresh session.`;
        return gt`The step's context and the results it reads don't fit together.`;
      case "agent":
        if (/(?:^|\.)nodes\.[^.]+\.script$/.test(path))
          return gt`This script step has no project file to run. Choose one.`;
        if (/(?:^|\.)nodes\.[^.]+\.agentId$/.test(path))
          return gt`A router without an agent needs a condition on every branch but exactly one. Add the conditions, or choose an agent.`;
        return gt`This step needs an agent, or has a setting its kind or agent can't use.`;
      case "output":
        return gt`Every path ends with an output step.`;
      case "subflow":
        return gt`Choose a subflow that exists and doesn't run itself.`;
    }
  };
}

/** Why an edit the person tried would break the graph, so it isn't offered. */
export function useEditProblemText() {
  const gt = useGT();
  return (problem: PlacementProblem | "router-fork"): string => {
    switch (problem) {
      case "router-branch":
        return gt`A router runs one of its branches. Add a branch after the router instead.`;
      case "no-incoming":
        return gt`Nothing leads into this step, so nothing can run beside it.`;
      case "mid-path":
        return gt`An output ends the path. Add it after the last step or as a router branch.`;
      case "side-step":
        return gt`This step is only consulted from the side. Add steps to the main path.`;
      case "router-fork":
        return gt`This router branch leads to several steps. Remove or reconnect them first.`;
    }
  };
}
