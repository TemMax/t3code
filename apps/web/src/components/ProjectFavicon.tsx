import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  getProjectFaviconResourceKey,
  isProjectFaviconFallbackUrl,
} from "@t3tools/shared/projectFavicon";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import type { ProjectIconOverride, ProjectIconColor } from "@t3tools/contracts/project";
import { FolderCodeIcon, ListTreeIcon } from "lucide-react";
import type { ComponentType, ReactNode } from "react";
import { createElement, lazy, Suspense, useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import { projectFaviconCache } from "../assets/projectFaviconCache";
import * as Atom from "effect/reactivity/Atom";
import {
  projectFaviconColorAtom,
  projectFaviconUrlAtom,
  refreshProjectFaviconUrl,
} from "../state/assets";
import { deriveProjectIdentity } from "../projectIdentity";
import { projectIconColorClassName, projectTitleColorClassName } from "../projectIconColors";
import { ProjectMonogram } from "./ProjectMonogram";
import { observeIntersection } from "~/lib/observeIntersection";
import { cn } from "~/lib/utils";

// All lucide icons load as one chunk, only once a project uses a lucide override.
const LucideProjectIcon = lazy(() =>
  import("../lib/lucideIconByName").then(({ lucideIconByName }) => ({
    default: function LucideProjectIcon(props: { name: string; className: string }) {
      return createElement(lucideIconByName(props.name) ?? FolderCodeIcon, {
        className: props.className,
      });
    },
  })),
);

function DynamicProjectIconFallback() {
  return <FolderCodeIcon className="size-full text-inherit" />;
}

const DEFERRED_FAVICON_SETTLE_MS = 50;

export type ProjectFaviconProject = Pick<
  EnvironmentProject,
  "environmentId" | "workspaceRoot" | "title" | "faviconPath" | "projectIcon"
>;
const NO_FAVICON_URL = Atom.make<string | null>(null);
const NO_FAVICON_COLOR = Atom.make<ProjectIconColor | null>(null);

/** The text colour class that ties a project's title to the colour its icon shows. */
export function useProjectTitleColorClassName(
  project: ProjectFaviconProject | null,
  // False leaves the icon unrequested, as `defer` does for the icon itself.
  loadIcon = true,
) {
  const target =
    loadIcon && project && project.projectIcon == null
      ? {
          environmentId: project.environmentId,
          cwd: project.workspaceRoot,
          faviconPath: project.faviconPath,
        }
      : null;
  const faviconUrl = useAtomValue(target ? projectFaviconUrlAtom(target) : NO_FAVICON_URL);
  const faviconColor = useAtomValue(target ? projectFaviconColorAtom(target) : NO_FAVICON_COLOR);
  if (!project) return null;
  const icon = project.projectIcon;
  const color =
    icon?.kind === "monogram" || icon?.kind === "lucide"
      ? icon.color
      : icon?.kind === "emoji"
        ? null
        : faviconUrl && !isProjectFaviconFallbackUrl(faviconUrl)
          ? faviconColor
          : project.title.trim()
            ? deriveProjectIdentity(project.title).color
            : null;
  return color ? projectTitleColorClassName(color) : null;
}

interface ProjectFaviconProps {
  readonly project: ProjectFaviconProject;
  readonly className?: string | undefined;
  readonly fallbackIcon?: ComponentType<{ className?: string }> | undefined;
  /** Projects whose icon to show, in order, when this project has none. */
  readonly fallbackProjects?: ReadonlyArray<ProjectFaviconProject>;
  /** The monogram shown when none of them has an icon. Defaults to this project's title. */
  readonly monogramTitle?: string;
  /** Defers automatic icon URL requests until the icon stays visible briefly. */
  readonly defer?: boolean | undefined;
}

function renderExplicitProjectIcon(
  icon: ProjectIconOverride | null | undefined,
  className?: string,
): ReactNode | null {
  if (icon?.kind === "monogram") {
    return <ProjectMonogram text={icon.text} color={icon.color} className={className} />;
  }
  if (icon?.kind === "emoji") {
    return (
      <ProjectFaviconFallback className={className} icon={FolderCodeIcon} emoji={icon.emoji} />
    );
  }
  if (icon?.kind === "lucide") {
    const colorClassName = projectIconColorClassName(icon.color);
    const iconClassName = cn(
      "inline-flex size-3.5 shrink-0 items-center justify-center",
      colorClassName,
      className,
    );
    return (
      <span aria-hidden="true" className={iconClassName}>
        <Suspense fallback={<DynamicProjectIconFallback />}>
          <LucideProjectIcon name={icon.name} className={cn("size-full", colorClassName)} />
        </Suspense>
      </span>
    );
  }
  return null;
}

export function ProjectFavicon(input: ProjectFaviconProps) {
  const explicit = renderExplicitProjectIcon(input.project.projectIcon, input.className);
  if (explicit !== null) return explicit;
  if (input.defer) return <DeferredAutomaticProjectFavicon {...input} />;
  return <AutomaticProjectFavicon {...input} />;
}

function previewProjectIcon(input: ProjectFaviconProps): ReactNode {
  const candidates = input.fallbackProjects
    ? [input.project, ...input.fallbackProjects]
    : [input.project];
  for (const candidate of candidates) {
    const explicit = renderExplicitProjectIcon(candidate.projectIcon, input.className);
    if (explicit !== null) return explicit;
    const cached = projectFaviconCache.peek({
      environmentId: candidate.environmentId,
      cwd: candidate.workspaceRoot,
      faviconPath: candidate.faviconPath,
    });
    if (cached && !isProjectFaviconFallbackUrl(cached)) {
      return (
        <img
          src={cached}
          alt=""
          className={cn("size-3.5 shrink-0 rounded-[25%] object-contain", input.className)}
        />
      );
    }
  }
  return (
    <ProjectFaviconFallback
      className={input.className}
      icon={input.fallbackIcon ?? FolderCodeIcon}
      projectName={input.monogramTitle ?? input.project.title}
    />
  );
}

/** Turns true once the observed node has stayed visible briefly, so a flyby requests nothing. */
export function useSettledVisibility() {
  const [activated, setActivated] = useState(() => typeof IntersectionObserver === "undefined");
  return {
    activated,
    ref: (node: HTMLElement | null) => {
      if (!node || activated) return;
      const win = node.ownerDocument.defaultView ?? window;
      let frame: number | undefined;
      let timer: number | undefined;
      const cancel = () => {
        if (frame !== undefined) {
          win.cancelAnimationFrame(frame);
          frame = undefined;
        }
        if (timer !== undefined) {
          win.clearTimeout(timer);
          timer = undefined;
        }
      };
      const unobserve = observeIntersection(node, (entry) => {
        if (!entry.isIntersecting) {
          cancel();
          return;
        }
        if (frame !== undefined || timer !== undefined) return;
        frame = win.requestAnimationFrame(() => {
          frame = undefined;
          timer = win.setTimeout(() => {
            timer = undefined;
            setActivated(true);
          }, DEFERRED_FAVICON_SETTLE_MS);
        });
      });
      return () => {
        cancel();
        unobserve();
      };
    },
  };
}

function DeferredAutomaticProjectFavicon(input: ProjectFaviconProps) {
  const { activated, ref } = useSettledVisibility();
  if (activated) {
    return <AutomaticProjectFavicon {...input} />;
  }
  return (
    <span ref={ref} className="inline-flex shrink-0">
      {previewProjectIcon(input)}
    </span>
  );
}

function AutomaticProjectFavicon(input: ProjectFaviconProps) {
  const { project } = input;
  const target = {
    environmentId: project.environmentId,
    cwd: project.workspaceRoot,
    faviconPath: project.faviconPath,
  };
  const src = useAtomValue(projectFaviconUrlAtom(target));
  const FallbackIcon = input.fallbackIcon ?? FolderCodeIcon;
  const monogramTitle = input.monogramTitle ?? project.title;

  if (!src || isProjectFaviconFallbackUrl(src)) {
    const [nextProject, ...laterProjects] = input.fallbackProjects ?? [];
    if (nextProject) {
      return (
        <ProjectFavicon
          project={nextProject}
          className={input.className}
          fallbackIcon={input.fallbackIcon}
          fallbackProjects={laterProjects}
          monogramTitle={monogramTitle}
        />
      );
    }
    return (
      <ProjectFaviconFallback
        className={input.className}
        icon={FallbackIcon}
        projectName={monogramTitle}
      />
    );
  }

  const cacheKey = getProjectFaviconResourceKey(
    project.environmentId,
    project.workspaceRoot,
    project.faviconPath,
  );

  return (
    <ProjectFaviconImage
      key={cacheKey}
      src={src}
      className={input.className}
      fallbackIcon={FallbackIcon}
      fallbackProjectName={monogramTitle}
      // An icon too large to cache inline loads from a signed URL that expires.
      onRemoteLoadError={() => refreshProjectFaviconUrl(target)}
    />
  );
}

function ProjectFaviconFallback({
  className,
  icon: Icon,
  emoji,
  projectName,
}: {
  readonly className?: string | undefined;
  readonly icon: ComponentType<{ className?: string }>;
  readonly emoji?: string | undefined;
  readonly projectName?: string | undefined;
}) {
  if (projectName && projectName.trim().length > 0) {
    const identity = deriveProjectIdentity(projectName);
    return (
      <ProjectMonogram text={identity.monogram} color={identity.color} className={className} />
    );
  }

  if (emoji) {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "inline-flex size-3.5 shrink-0 items-center justify-center leading-none [container-type:size]",
          className,
        )}
      >
        <span className="text-[length:80cqh] leading-none">{emoji}</span>
      </span>
    );
  }

  return <Icon className={cn("size-3.5 shrink-0 text-icon-muted", className)} />;
}

function ProjectFaviconImage({
  src,
  className,
  fallbackIcon: FallbackIcon,
  fallbackProjectName,
  onRemoteLoadError,
}: {
  readonly src: string;
  readonly className?: string | undefined;
  readonly fallbackIcon: ComponentType<{ className?: string }>;
  readonly fallbackProjectName?: string | undefined;
  readonly onRemoteLoadError: () => void;
}) {
  const [displayedSrc, setDisplayedSrc] = useState<string | null>(() =>
    src.startsWith("data:image/") ? src : null,
  );
  // One refresh per failure: a fresh URL for a file that cannot load would fail again.
  const [refreshedAfterError, setRefreshedAfterError] = useState(false);
  const isLoading = displayedSrc !== src;
  const handleLoadError = (failedSrc: string) => {
    setDisplayedSrc((currentSrc) => (currentSrc === failedSrc ? null : currentSrc));
    if (failedSrc.startsWith("data:") || refreshedAfterError) return;
    setRefreshedAfterError(true);
    onRemoteLoadError();
  };

  return (
    <>
      {displayedSrc === null ? (
        <ProjectFaviconFallback
          className={className}
          icon={FallbackIcon}
          projectName={fallbackProjectName}
        />
      ) : null}
      {displayedSrc ? (
        <img
          src={displayedSrc}
          alt=""
          className={cn("size-3.5 shrink-0 rounded-[25%] object-contain", className)}
          onError={() => handleLoadError(displayedSrc)}
        />
      ) : null}
      {isLoading ? (
        // The attribute, not just the class: preflight hides [hidden] with !important, which
        // unlayered rules such as `.chat-markdown img` cannot override.
        <img
          src={src}
          alt=""
          hidden
          className="hidden"
          onLoad={() => {
            setDisplayedSrc(src);
            setRefreshedAfterError(false);
          }}
          onError={() => handleLoadError(src)}
        />
      ) : null}
    </>
  );
}

export function ProjectIconGlyph(props: { icon: ProjectIconOverride; className: string }) {
  return renderExplicitProjectIcon(props.icon, props.className);
}

export function ThreadGroupIcon(props: { icon: ThreadGroup["icon"]; className: string }) {
  return props.icon ? (
    <ProjectIconGlyph icon={props.icon} className={props.className} />
  ) : (
    <ListTreeIcon className={props.className} />
  );
}
