import { useGT, part, plural } from "gt-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { observeResize } from "~/lib/observeResize";
import type { SidebarSection } from "../Sidebar.logic";
import { Collapsible, CollapsiblePanel } from "../ui/collapsible";

const CURVE_RADIUS = 8;

export interface SidebarWorkerGroupProps {
  readonly expanded: boolean;
  readonly trunkX: number;
  readonly branchEndX: number;
  readonly trunkTopOffset: number;
  /** Read by the list motion, as on thread rows. */
  readonly section?: SidebarSection | undefined;
  /** The lead lists in a named group that goes on below, so its rail runs past the workers. */
  readonly outlineRail?: "active" | "idle" | undefined;
  readonly children: ReactNode;
}

/** Marks the block of workers that follows a lead's row in the list. */
const WORKER_GROUP_ATTRIBUTE = "data-sidebar-worker-group";

/** The list rows after `heading` that show `keys`, passing over the workers under each lead. */
export function groupMemberRows(heading: Element, keys: ReadonlySet<string>): HTMLElement[] {
  const rows: HTMLElement[] = [];
  for (let node = heading.nextElementSibling; node; node = node.nextElementSibling) {
    if (!(node instanceof HTMLElement)) break;
    if (node.hasAttribute(WORKER_GROUP_ATTRIBUTE)) continue;
    if (!keys.has(node.dataset.threadItem ?? "")) break;
    rows.push(node);
  }
  return rows;
}

/** The height of the open workers under a lead's row. */
export function workerBlockHeight(row: Element): number {
  const block = row.nextElementSibling;
  return block?.hasAttribute(WORKER_GROUP_ATTRIBUTE) ? block.getBoundingClientRect().height : 0;
}

function measureAnchorCentres(container: HTMLElement): number[] {
  const top = container.getBoundingClientRect().top;
  return Array.from(container.querySelectorAll("[data-thread-group-anchor]"), (anchor) => {
    const box = anchor.getBoundingClientRect();
    return box.top - top + box.height / 2;
  });
}

function buildTreePath(
  centres: readonly number[],
  trunkX: number,
  branchEndX: number,
  trunkTopOffset: number,
): string {
  const last = centres.at(-1);
  if (last === undefined) return "";
  const segments = [
    `M ${trunkX} ${-trunkTopOffset} V ${last - CURVE_RADIUS} Q ${trunkX} ${last} ${trunkX + CURVE_RADIUS} ${last} H ${branchEndX}`,
  ];
  for (const centre of centres.slice(0, -1)) {
    segments.push(
      `M ${trunkX} ${centre - CURVE_RADIUS} Q ${trunkX} ${centre} ${trunkX + CURVE_RADIUS} ${centre} H ${branchEndX}`,
    );
  }
  return segments.join(" ");
}

/** The workers under a lead's row (`groupParentThreadId`). Named groups use SidebarThreadGroup. */
export function SidebarWorkerGroup(props: SidebarWorkerGroupProps) {
  const { expanded, trunkX, branchEndX, trunkTopOffset, children } = props;
  const containerRef = useRef<HTMLDivElement>(null);
  const [centres, setCentres] = useState<readonly number[]>([]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- anchor centres exist only in the laid-out DOM, so the tree path is measured after layout and whenever the container resizes
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const update = () => {
      // A collapsing group keeps its path until the panel has shut, so workers never slide away without their line.
      const next = expanded
        ? measureAnchorCentres(container)
        : container.getBoundingClientRect().height === 0
          ? []
          : null;
      if (next === null) return;
      setCentres((previous) =>
        previous.length === next.length && previous.every((value, index) => value === next[index])
          ? previous
          : next,
      );
    };
    update();
    return observeResize(container, update);
  }, [expanded]);

  const path = buildTreePath(centres, trunkX, branchEndX, trunkTopOffset);

  return (
    <Collapsible
      open={expanded}
      data-sidebar-section={props.section}
      {...{ [WORKER_GROUP_ATTRIBUTE]: "" }}
    >
      <div ref={containerRef} className="relative">
        {props.outlineRail ? (
          <span
            aria-hidden
            className={cn(
              "pointer-events-none absolute start-3 -top-px bottom-0 w-px bg-sidebar-foreground",
              props.outlineRail === "active" ? "opacity-40" : "opacity-20",
            )}
          />
        ) : null}
        {path ? (
          // Clipped to the panel's current height, so a growing group never draws past its last row.
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 bottom-0 overflow-hidden"
            style={{ top: -trunkTopOffset }}
          >
            <svg className="size-full" fill="none">
              <path
                d={path}
                transform={`translate(0 ${trunkTopOffset})`}
                className="stroke-muted-foreground/50"
                strokeWidth={1.5}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </div>
        ) : null}
        <CollapsiblePanel>{children}</CollapsiblePanel>
      </div>
    </Collapsible>
  );
}

export function SidebarWorkerGroupOverflowRow(props: {
  kind: "settled" | "snoozed";
  count: number;
  onExpand: () => void;
  expanded?: boolean;
  onCollapse?: () => void;
  /** Folder rows draw the branch further right, so the label starts where worker titles do. */
  inFolder?: boolean;
}) {
  const gt = useGT();
  const showingLess = props.expanded === true;
  return (
    <button
      type="button"
      className={cn(
        "block w-full cursor-pointer py-1 pe-2 text-left text-xs text-muted-foreground hover:text-foreground",
        props.inFolder ? "ps-15" : "ps-2.5",
      )}
      onClick={showingLess ? props.onCollapse : props.onExpand}
    >
      {showingLess ? (
        gt`Show less`
      ) : (
        <span data-thread-group-anchor>
          {props.kind === "settled"
            ? gt`${plural({ count: props.count }, { other: part`+${{ count: props.count }} settled` })}`
            : gt`${plural({ count: props.count }, { other: part`+${{ count: props.count }} snoozed` })}`}
        </span>
      )}
    </button>
  );
}
