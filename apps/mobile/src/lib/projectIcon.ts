import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { ProjectIconColor, type ProjectIconOverride } from "@t3tools/contracts/project";
import { isProjectFaviconFallbackUrl } from "@t3tools/shared/projectFavicon";
import { projectMonogram } from "@t3tools/shared/projectMonogram";
import type { AppSymbolName } from "../components/ui/AppSymbol";

export type ProjectIconGlyph =
  | { readonly kind: "emoji"; readonly emoji: string }
  | { readonly kind: "monogram"; readonly text: string; readonly color: ProjectIconColor };

/** Hermes lacks Intl.Segmenter; fold combining marks into base characters instead. */
export function countGlyphs(text: string): number {
  return Array.from(text.replace(/\p{M}/gu, "")).length;
}

function projectMonogramColor(projectName: string): ProjectIconColor {
  // Same mapping as en-US, but Hermes on Android routes the locale-aware call through Java (~5 ms each).
  const seed = projectName.normalize("NFKC").trim().toLowerCase() || "project";
  let index = 0;
  for (const glyph of seed) {
    index = (index * 31 + (glyph.codePointAt(0) ?? 0)) % ProjectIconColor.literals.length;
  }
  return ProjectIconColor.literals[index] ?? "blue";
}

export function projectAutoMonogram(projectTitle: string): ProjectIconGlyph | null {
  if (!projectTitle.trim()) return null;
  return {
    kind: "monogram",
    text: projectMonogram(projectTitle),
    color: projectMonogramColor(projectTitle),
  };
}

export function resolveProjectIconGlyph(
  projectIcon: ProjectIconOverride | null | undefined,
  projectTitle: string,
): ProjectIconGlyph | null {
  switch (projectIcon?.kind) {
    case "emoji":
      return { kind: "emoji", emoji: projectIcon.emoji };
    case "monogram":
      return { kind: "monogram", text: projectIcon.text, color: projectIcon.color };
    case "lucide":
      return { kind: "monogram", text: projectMonogram(projectTitle), color: projectIcon.color };
    case undefined:
      return null;
  }
}

const SYMBOL_BY_LUCIDE_NAME: Partial<Record<string, AppSymbolName>> = {
  "message-square-dashed": "text.bubble",
};

export function resolveProjectIconSymbol(
  projectIcon: ProjectIconOverride | null | undefined,
): { readonly name: AppSymbolName; readonly color: ProjectIconColor } | null {
  if (projectIcon?.kind !== "lucide") return null;
  const name = SYMBOL_BY_LUCIDE_NAME[projectIcon.name];
  return name ? { name, color: projectIcon.color } : null;
}

export type ProjectChipIcon = { readonly kind: "favicon"; readonly uri: string } | ProjectIconGlyph;

interface ProjectChipIconSource {
  readonly title: string;
  readonly workspaceRoot: string;
  readonly projectIcon?: ProjectIconOverride | null;
}

export function resolveProjectChipIcon<Project extends ProjectChipIconSource>(
  project: Project,
  scratchWorkspaceRoot: string | null | undefined,
  faviconUrl: (source: Project) => string | null,
  fallbacks: ReadonlyArray<Project> = [],
): ProjectChipIcon | null {
  if (isScratchProject(project, scratchWorkspaceRoot)) return null;
  for (const source of [project, ...fallbacks]) {
    const glyph = resolveProjectIconGlyph(source.projectIcon, project.title);
    if (glyph) return glyph;
    const url = faviconUrl(source);
    if (url && !isProjectFaviconFallbackUrl(url)) return { kind: "favicon", uri: url };
  }
  return projectAutoMonogram(project.title);
}

const PROJECT_ICON_COLOR_CLASSES: Record<
  ProjectIconColor,
  {
    readonly text: string;
    readonly tint: string;
    readonly background: string;
    readonly title: string;
  }
> = {
  gray: {
    text: "text-gray-500",
    tint: "accent-gray-500",
    background: "bg-gray-500/15",
    title: "text-adaptive-gray-700-400",
  },
  red: {
    text: "text-red-500",
    tint: "accent-red-500",
    background: "bg-red-500/15",
    title: "text-adaptive-red-700-400",
  },
  orange: {
    text: "text-orange-500",
    tint: "accent-orange-500",
    background: "bg-orange-500/15",
    title: "text-adaptive-orange-700-400",
  },
  amber: {
    text: "text-amber-500",
    tint: "accent-amber-500",
    background: "bg-amber-500/15",
    title: "text-adaptive-amber-700-400",
  },
  yellow: {
    text: "text-yellow-500",
    tint: "accent-yellow-500",
    background: "bg-yellow-500/15",
    title: "text-adaptive-yellow-700-400",
  },
  lime: {
    text: "text-lime-500",
    tint: "accent-lime-500",
    background: "bg-lime-500/15",
    title: "text-adaptive-lime-700-400",
  },
  green: {
    text: "text-green-500",
    tint: "accent-green-500",
    background: "bg-green-500/15",
    title: "text-adaptive-green-700-400",
  },
  emerald: {
    text: "text-emerald-500",
    tint: "accent-emerald-500",
    background: "bg-emerald-500/15",
    title: "text-adaptive-emerald-700-400",
  },
  teal: {
    text: "text-teal-500",
    tint: "accent-teal-500",
    background: "bg-teal-500/15",
    title: "text-adaptive-teal-700-400",
  },
  cyan: {
    text: "text-cyan-500",
    tint: "accent-cyan-500",
    background: "bg-cyan-500/15",
    title: "text-adaptive-cyan-700-400",
  },
  sky: {
    text: "text-sky-500",
    tint: "accent-sky-500",
    background: "bg-sky-500/15",
    title: "text-adaptive-sky-700-400",
  },
  blue: {
    text: "text-blue-500",
    tint: "accent-blue-500",
    background: "bg-blue-500/15",
    title: "text-adaptive-blue-700-400",
  },
  indigo: {
    text: "text-indigo-500",
    tint: "accent-indigo-500",
    background: "bg-indigo-500/15",
    title: "text-adaptive-indigo-700-400",
  },
  violet: {
    text: "text-violet-500",
    tint: "accent-violet-500",
    background: "bg-violet-500/15",
    title: "text-adaptive-violet-700-400",
  },
  purple: {
    text: "text-purple-500",
    tint: "accent-purple-500",
    background: "bg-purple-500/15",
    title: "text-adaptive-purple-700-400",
  },
  fuchsia: {
    text: "text-fuchsia-500",
    tint: "accent-fuchsia-500",
    background: "bg-fuchsia-500/15",
    title: "text-adaptive-fuchsia-700-400",
  },
  pink: {
    text: "text-pink-500",
    tint: "accent-pink-500",
    background: "bg-pink-500/15",
    title: "text-adaptive-pink-700-400",
  },
  rose: {
    text: "text-rose-500",
    tint: "accent-rose-500",
    background: "bg-rose-500/15",
    title: "text-adaptive-rose-700-400",
  },
};

export function projectIconColorClassNames(color: ProjectIconColor) {
  return PROJECT_ICON_COLOR_CLASSES[color];
}
