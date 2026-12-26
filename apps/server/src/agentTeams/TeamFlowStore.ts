// oxlint-disable-next-line effecttsgo/node-builtin-import -- one-shot hash for a deterministic file name
import * as NodeCrypto from "node:crypto";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  MAX_TEAM_FLOW_JSON_BYTES,
  MAX_TEAM_FLOW_VERSIONS,
  MAX_TEAM_FLOWS,
  TEAM_FLOW_FILE_FORMAT_VERSION,
  TeamFlowError,
  TeamFlowVersion,
  teamFlowFormatVersion,
  teamFlowLeadModel,
  teamFlowPick,
  teamFlowReadableAt,
  validateTeamFlow,
  type TeamFlowCatalogEvent,
  type TeamFlowHistoryResult,
  type TeamFlowPublishInput,
  type TeamFlowPublishResult,
  type TeamFlowSummary,
  type TeamFlowVersionInfo,
} from "@t3tools/contracts/teamFlow";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";

/** Who asks for a write. Only a session a person signed in or paired may publish or archive. */
export interface TeamFlowWriter {
  readonly person?: true;
}

/** A client reading a version: the newest team format it keeps, none for an older client. */
export interface TeamFlowReader {
  readonly formatVersion?: number | undefined;
}

const VERSION_FILE = /^v([0-9]{6,9})\.json$/;
const ARCHIVE_FILE = "archive.json";
const CHAT_FILE = "chat.json";
const FLOW_DIR = /^[A-Za-z0-9_-]{1,40}$/;

// A graph is saved in the format it needs, which servers that know only earlier ones refuse to
// decode: they would drop its fields and, say, hand out a text-only agent with full tools.
const VersionFileJson = Schema.fromJsonString(
  Schema.Struct({ format: Schema.Literals([1, 2, 3, 4]), version: TeamFlowVersion }),
);
const ArchiveFileJson = Schema.fromJsonString(
  Schema.Struct({ format: Schema.Literal(1), archivedAt: Schema.NullOr(Schema.String) }),
);
const ChatFileJson = Schema.fromJsonString(
  Schema.Struct({ format: Schema.Literal(1), threadId: Schema.NullOr(ThreadId) }),
);
const decodeChatFile = Schema.decodeUnknownEffect(ChatFileJson);
const encodeChatFile = Schema.encodeEffect(ChatFileJson);
const decodeVersionFile = Schema.decodeUnknownEffect(VersionFileJson);
const encodeVersionFile = Schema.encodeEffect(VersionFileJson);
const decodeArchiveFile = Schema.decodeUnknownEffect(ArchiveFileJson);
const encodeArchiveFile = Schema.encodeEffect(ArchiveFileJson);

interface FlowIndex {
  readonly id: string;
  readonly migratedFrom?: string;
  /** Reserve every number on disk, even if unreadable. Only history needs older versions' names. */
  readonly versions: ReadonlyMap<number, TeamFlowVersionInfo | undefined>;
  readonly latest: TeamFlowVersionInfo;
  readonly lead: ModelSelection | undefined;
  /** The team format the latest version needs. */
  readonly latestFormat: number;
  readonly archivedAt: string | null;
}

function requireSpace(flows: ReadonlyMap<string, FlowIndex>) {
  let active = 0;
  for (const flow of flows.values()) {
    if (flow.archivedAt === null && ++active >= MAX_TEAM_FLOWS)
      return Effect.fail(
        new TeamFlowError({
          reason: "full",
          detail: `You can have ${MAX_TEAM_FLOWS} active teams. Archive one to make room.`,
        }),
      );
  }
  return Effect.void;
}

const randomToken = (bytes: number) =>
  Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(bytes))).toString("base64url");

const versionFileName = (version: number) => `v${String(version).padStart(6, "0")}.json`;

const versionInfo = (stored: TeamFlowVersion): TeamFlowVersionInfo => ({
  version: stored.version,
  name: stored.graph.name,
  publishedAt: stored.publishedAt,
});

const toSummary = (flow: FlowIndex): TeamFlowSummary => ({
  id: flow.id,
  ...(flow.migratedFrom && { migratedFrom: flow.migratedFrom }),
  name: flow.latest.name,
  version: flow.latest.version,
  ...(flow.lead && { lead: flow.lead }),
  publishedAt: flow.latest.publishedAt,
  archivedAt: flow.archivedAt,
});

const storageError = (error: { readonly message: string }) =>
  new TeamFlowError({ reason: "storage", detail: error.message });

const unreadable = (detail: string) =>
  new TeamFlowError({
    reason: "forbidden",
    detail: `${detail} uses settings which this version of T3 Code would drop. Update T3 Code to open it.`,
  });

const notFound = (id: string, version?: number) =>
  new TeamFlowError({
    reason: "not-found",
    detail: version === undefined ? `No team ${id}.` : `No version ${version} of team ${id}.`,
  });

const isAlreadyExists = (error: PlatformError.PlatformError) =>
  error.reason._tag === "AlreadyExists" ||
  (error.reason.cause as NodeJS.ErrnoException | undefined)?.code === "EEXIST";

export class TeamFlowStore extends Context.Service<
  TeamFlowStore,
  {
    /** Every team, archived ones included, newest publication first. */
    readonly list: Effect.Effect<ReadonlyArray<TeamFlowSummary>, TeamFlowError>;
    /**
     * A published version; it never changes and stays readable after archiving. With `reader`,
     * a version the client would not keep whole fails with `forbidden`; the server's own reads
     * pass none and get every version as it is.
     */
    readonly get: (
      id: string,
      version: number,
      reader?: TeamFlowReader,
    ) => Effect.Effect<TeamFlowVersion, TeamFlowError>;
    readonly history: (id: string) => Effect.Effect<TeamFlowHistoryResult, TeamFlowError>;
    /** Creates version 1, or the next version while `expectedVersion` is still the latest. */
    readonly publish: (
      input: TeamFlowPublishInput,
      writer: TeamFlowWriter,
    ) => Effect.Effect<TeamFlowPublishResult, TeamFlowError>;
    /** Stops new threads from picking the team; its versions stay readable. */
    readonly archive: (
      id: string,
      writer: TeamFlowWriter,
    ) => Effect.Effect<TeamFlowSummary, TeamFlowError>;
    readonly restore: (
      id: string,
      writer: TeamFlowWriter,
    ) => Effect.Effect<TeamFlowSummary, TeamFlowError>;
    /** A snapshot, then each change. Subscribes before reading, so no change is lost. */
    readonly subscribe: Stream.Stream<TeamFlowCatalogEvent, TeamFlowError>;
    /**
     * The team's chat in the editor, which is kept with the team so it is there on every device
     * and after a restart. Null for a team that never had one.
     */
    readonly editorChat: (id: string) => Effect.Effect<ThreadId | null, TeamFlowError>;
    readonly setEditorChat: (
      id: string,
      threadId: ThreadId | null,
    ) => Effect.Effect<void, TeamFlowError>;
    /** The thread of every team's chat, with its team. */
    readonly editorChatThreads: Effect.Effect<ReadonlyMap<ThreadId, string>, TeamFlowError>;
  }
>()("t3/agentTeams/TeamFlowStore") {}

const make = Effect.gen(function* () {
  const { teamFlowsDir } = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const semaphore = yield* Semaphore.make(1);
  const index = yield* Ref.make<ReadonlyMap<string, FlowIndex> | undefined>(undefined);
  const changes = yield* PubSub.unbounded<TeamFlowSummary>();

  const flowDir = (id: string) => path.join(teamFlowsDir, id);

  const readArchive = Effect.fn("TeamFlowStore.readArchive")(function* (id: string) {
    const raw = yield* fs.readFileString(path.join(flowDir(id), ARCHIVE_FILE)).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
    if (raw === undefined) return null;
    return yield* decodeArchiveFile(raw).pipe(
      Effect.map((file) => file.archivedAt),
      // Unreadable reads as archived: a damaged marker must not put the team back in use.
      Effect.catch(() =>
        Effect.logWarning("unreadable team flow archive marker", { id }).pipe(
          Effect.as(DateTime.formatIso(DateTime.makeUnsafe(0))),
        ),
      ),
    );
  });

  const readChat = Effect.fn("TeamFlowStore.readChat")(function* (id: string) {
    const raw = yield* fs.readFileString(path.join(flowDir(id), CHAT_FILE)).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
    if (raw === undefined) return null;
    return yield* decodeChatFile(raw).pipe(
      Effect.map((file) => file.threadId),
      Effect.catch(() =>
        Effect.logWarning("unreadable team flow chat marker", { id }).pipe(Effect.as(null)),
      ),
    );
  });

  const readVersion = Effect.fn("TeamFlowStore.readVersion")(function* (
    id: string,
    version: number,
  ) {
    const raw = yield* fs.readFileString(path.join(flowDir(id), versionFileName(version))).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
    if (raw === undefined) return undefined;
    const file = yield* decodeVersionFile(raw).pipe(
      Effect.catch((error) =>
        Effect.logWarning("unreadable team flow version", {
          id,
          version,
          detail: error.message,
        }).pipe(Effect.as(undefined)),
      ),
    );
    if (file === undefined) return undefined;
    return file.version.id === id && file.version.version === version ? file.version : undefined;
  });

  const loadFlow = Effect.fn("TeamFlowStore.loadFlow")(function* (id: string) {
    const names = yield* fs.readDirectory(flowDir(id));
    const versions = new Map<number, TeamFlowVersionInfo | undefined>();
    for (const name of names) {
      const match = VERSION_FILE.exec(name);
      if (match !== null) versions.set(Number(match[1]), undefined);
    }
    for (const number of [...versions.keys()].toSorted((a, b) => b - a)) {
      const stored = yield* readVersion(id, number);
      if (stored === undefined) continue;
      const latest = versionInfo(stored);
      versions.set(number, latest);
      return {
        id,
        ...(stored.migratedFrom && { migratedFrom: stored.migratedFrom }),
        versions,
        latest,
        lead: teamFlowLeadModel(stored.graph),
        latestFormat: teamFlowFormatVersion(stored.graph),
        archivedAt: yield* readArchive(id),
      } satisfies FlowIndex;
    }
    return undefined;
  });

  const loadIndex = Effect.fn("TeamFlowStore.loadIndex")(function* () {
    const cached = yield* Ref.get(index);
    if (cached !== undefined) return cached;
    const names = yield* fs.readDirectory(teamFlowsDir).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed([] as string[]),
      ),
    );
    const flows = new Map<string, FlowIndex>();
    for (const name of names.toSorted()) {
      if (!FLOW_DIR.test(name)) continue;
      const flow = yield* loadFlow(name).pipe(
        Effect.catch((error) =>
          Effect.logWarning("unreadable team flow", { id: name, detail: error.message }).pipe(
            Effect.as(undefined),
          ),
        ),
      );
      if (flow !== undefined) flows.set(name, flow);
    }
    yield* Ref.set(index, flows);
    return flows as ReadonlyMap<string, FlowIndex>;
  });

  const commit = Effect.fn("TeamFlowStore.commit")(function* (flow: FlowIndex) {
    const flows = new Map(yield* loadIndex());
    flows.set(flow.id, flow);
    yield* Ref.set(index, flows);
    const summary = toSummary(flow);
    yield* PubSub.publish(changes, summary);
    return summary;
  });

  const requireEditor = Effect.fnUntraced(function* (writer: TeamFlowWriter) {
    if (writer.person !== true)
      return yield* new TeamFlowError({
        reason: "forbidden",
        detail: "Only a person signed in to this environment can change its teams.",
      });
    if (isManagedSettingPath(settings.managedPolicy, "agentTeams"))
      return yield* new TeamFlowError({
        reason: "forbidden",
        detail: "Your organization manages agent teams.",
      });
    const current = yield* settings.getSettings.pipe(Effect.mapError(storageError));
    if (!current.enableAgentTeams)
      return yield* new TeamFlowError({
        reason: "forbidden",
        detail: "Agent teams are turned off in this environment.",
      });
    return current;
  });

  const writeFile = Effect.fn("TeamFlowStore.writeFile")(function* (
    directory: string,
    name: string,
    contents: string,
    mode: "new-version" | "replace-marker",
  ) {
    yield* fs.makeDirectory(directory, { recursive: true });
    const tempPath = path.join(directory, `.${name}.${randomToken(6)}.tmp`);
    const target = path.join(directory, name);
    const write = Effect.scoped(
      Effect.gen(function* () {
        const file = yield* fs.open(tempPath, { flag: "wx", mode: 0o600 });
        yield* file.writeAll(new TextEncoder().encode(contents));
        yield* file.sync;
      }),
    );
    // A competing publication can win between reading the index and installing the file.
    const install =
      mode === "new-version"
        ? fs.link(tempPath, target).pipe(
            Effect.as(true),
            Effect.catchIf(isAlreadyExists, () => Effect.succeed(false)),
          )
        : fs.rename(tempPath, target).pipe(Effect.as(true));
    return yield* write.pipe(
      Effect.andThen(install),
      Effect.ensuring(fs.remove(tempPath, { force: true }).pipe(Effect.ignore)),
    );
  });

  const publish = Effect.fn("TeamFlowStore.publish")(function* (
    input: TeamFlowPublishInput,
    writer: TeamFlowWriter,
  ) {
    const current = yield* requireEditor(writer);
    const issues = validateTeamFlow(input.graph);
    if (issues.length > 0) {
      return yield* new TeamFlowError({
        reason: "invalid",
        detail: issues[0]!.message,
        issues,
      });
    }
    const flows = yield* loadIndex();
    const legacyIds = new Set(current.agentTeams.map((team) => team.id));
    let id = input.id;
    let version = 1;
    if (input.migrateFrom !== undefined) {
      const source = input.migrateFrom;
      const saved = current.agentTeams.find((team) => team.id === source.id);
      if (id !== undefined || !Equal.equals(saved, source)) {
        return yield* new TeamFlowError({
          reason: "conflict",
          detail: "The original team changed. Reopen it before publishing.",
        });
      }
      // Both writers must contend for the same immutable v1 file, even across processes.
      id = "m-" + NodeCrypto.createHash("sha256").update(source.id).digest("hex").slice(0, 32);
      if (flows.has(id) || legacyIds.has(teamFlowPick(id, 1))) {
        return yield* new TeamFlowError({
          reason: "conflict",
          detail: "This team already has a graph. Open the published version.",
        });
      }
      yield* requireSpace(flows);
    } else if (id === undefined) {
      yield* requireSpace(flows);
      // A named team saved by hand under a pick's id keeps it, so the new id avoids it.
      do id = randomToken(12);
      while (flows.has(id) || legacyIds.has(teamFlowPick(id, 1)));
    } else {
      const flow = flows.get(id);
      if (flow === undefined) return yield* notFound(id);
      if (flow.archivedAt !== null)
        return yield* new TeamFlowError({
          reason: "archived",
          detail: "Restore the team before publishing a new version.",
        });
      const highest = Math.max(...flow.versions.keys());
      if (highest !== flow.latest.version)
        return yield* new TeamFlowError({
          reason: "storage",
          detail:
            "The latest version cannot be read. Duplicate an earlier version to keep editing.",
        });
      // A client that would drop what the latest version uses must not replace it, even blind.
      if (flow.latestFormat > (input.formatVersion ?? TEAM_FLOW_FILE_FORMAT_VERSION))
        return yield* unreadable("The latest version of this team");
      if (input.expectedVersion !== highest)
        return yield* new TeamFlowError({
          reason: "conflict",
          detail: `Version ${highest} was published since version ${input.expectedVersion ?? "none"}.`,
          currentVersion: flow.latest.version,
        });
      if (flow.versions.size >= MAX_TEAM_FLOW_VERSIONS)
        return yield* new TeamFlowError({
          reason: "full",
          detail: "This team has too many versions; duplicate it to keep editing.",
        });
      version = highest + 1;
      if (legacyIds.has(teamFlowPick(id, version)))
        return yield* new TeamFlowError({
          reason: "conflict",
          detail: "A named team uses this version's id; duplicate the team to publish.",
          currentVersion: flow.latest.version,
        });
    }
    const publishedAt = DateTime.formatIso(yield* DateTime.now);
    const migratedFrom = input.migrateFrom?.id ?? flows.get(id)?.migratedFrom;
    const stored: TeamFlowVersion = {
      id,
      version,
      publishedAt,
      graph: input.graph,
      ...(migratedFrom && { migratedFrom }),
    };
    const format = teamFlowFormatVersion(input.graph);
    const contents = yield* encodeVersionFile({ format, version: stored }).pipe(
      Effect.mapError(storageError),
    );
    if (Buffer.byteLength(contents) > MAX_TEAM_FLOW_JSON_BYTES * 2)
      return yield* new TeamFlowError({ reason: "invalid", detail: "The graph is too large." });
    const created = yield* writeFile(
      flowDir(id),
      versionFileName(version),
      contents,
      "new-version",
    );
    if (!created) {
      // Another process published first: read what is there now.
      const fresh = yield* loadFlow(id);
      if (fresh !== undefined) yield* commit(fresh);
      return yield* new TeamFlowError({
        reason: "conflict",
        detail: `Version ${version} was published meanwhile.`,
        ...(fresh === undefined ? {} : { currentVersion: fresh.latest.version }),
      });
    }
    const info = versionInfo(stored);
    const previous = flows.get(id);
    const summary = yield* commit({
      id,
      ...(migratedFrom && { migratedFrom }),
      versions: new Map([...(previous?.versions ?? []), [version, info]]),
      latest: info,
      lead: teamFlowLeadModel(stored.graph),
      latestFormat: format,
      archivedAt: null,
    });
    return { summary, version: stored } satisfies TeamFlowPublishResult;
  });

  const setArchived = Effect.fn("TeamFlowStore.setArchived")(function* (
    id: string,
    writer: TeamFlowWriter,
    archived: boolean,
  ) {
    yield* requireEditor(writer);
    const flows = yield* loadIndex();
    const flow = flows.get(id);
    if (flow === undefined) return yield* notFound(id);
    if ((flow.archivedAt !== null) === archived) return toSummary(flow);
    if (!archived) yield* requireSpace(flows);
    const archivedAt = archived ? DateTime.formatIso(yield* DateTime.now) : null;
    const contents = yield* encodeArchiveFile({ format: 1, archivedAt }).pipe(
      Effect.mapError(storageError),
    );
    yield* writeFile(flowDir(id), ARCHIVE_FILE, contents, "replace-marker");
    return yield* commit({ ...flow, archivedAt });
  });

  const serialized = <A>(effect: Effect.Effect<A, TeamFlowError | PlatformError.PlatformError>) =>
    semaphore.withPermits(1)(
      // A client disconnect interrupts its handler; a half-run write would leave a stray file.
      Effect.uninterruptible(
        effect.pipe(
          Effect.catchTags({ PlatformError: (error) => Effect.fail(storageError(error)) }),
        ),
      ),
    );

  const list = serialized(loadIndex()).pipe(
    Effect.map((flows) =>
      [...flows.values()]
        .map(toSummary)
        .toSorted((a, b) =>
          a.publishedAt === b.publishedAt ? 0 : a.publishedAt < b.publishedAt ? 1 : -1,
        ),
    ),
  );

  return {
    list,
    editorChat: (id) =>
      serialized(
        Effect.gen(function* () {
          if (!(yield* loadIndex()).has(id)) return yield* notFound(id);
          return yield* readChat(id);
        }),
      ),
    setEditorChat: (id, threadId) =>
      serialized(
        Effect.gen(function* () {
          if (!(yield* loadIndex()).has(id)) return yield* notFound(id);
          const contents = yield* encodeChatFile({ format: 1, threadId }).pipe(
            Effect.mapError(storageError),
          );
          yield* writeFile(flowDir(id), CHAT_FILE, contents, "replace-marker");
        }),
      ),
    editorChatThreads: serialized(
      Effect.gen(function* () {
        const threads = new Map<ThreadId, string>();
        for (const id of (yield* loadIndex()).keys()) {
          const threadId = yield* readChat(id);
          if (threadId !== null) threads.set(threadId, id);
        }
        return threads as ReadonlyMap<ThreadId, string>;
      }),
    ),
    get: (id, version, reader) =>
      serialized(
        Effect.gen(function* () {
          const flow = (yield* loadIndex()).get(id);
          if (flow === undefined || !flow.versions.has(version))
            return yield* notFound(id, version);
          const stored = yield* readVersion(id, version);
          if (stored === undefined)
            return yield* new TeamFlowError({
              reason: "storage",
              detail: `Version ${version} of team ${id} cannot be read.`,
            });
          if (reader !== undefined && !teamFlowReadableAt(stored.graph, reader.formatVersion))
            return yield* unreadable(`Version ${version} of this team`);
          return stored;
        }),
      ),
    history: (id) =>
      serialized(
        Effect.gen(function* () {
          const flows = yield* loadIndex();
          const flow = flows.get(id);
          if (flow === undefined) return yield* notFound(id);
          const versions = new Map(flow.versions);
          for (const [number, info] of flow.versions) {
            if (info !== undefined || number > flow.latest.version) continue;
            const stored = yield* readVersion(id, number);
            if (stored !== undefined) versions.set(number, versionInfo(stored));
          }
          yield* Ref.set(index, new Map(flows).set(id, { ...flow, versions }));
          return {
            summary: toSummary(flow),
            versions: [...versions.values()]
              .filter((info) => info !== undefined)
              .toSorted((a, b) => b.version - a.version),
          } satisfies TeamFlowHistoryResult;
        }),
      ),
    publish: (input, writer) => serialized(publish(input, writer)),
    archive: (id, writer) => serialized(setArchived(id, writer, true)),
    restore: (id, writer) => serialized(setArchived(id, writer, false)),
    subscribe: Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes);
        const flows = yield* list;
        return Stream.concat(
          Stream.make({
            type: "snapshot",
            flows,
          } satisfies TeamFlowCatalogEvent as TeamFlowCatalogEvent),
          Stream.fromSubscription(subscription).pipe(
            Stream.map((flow): TeamFlowCatalogEvent => ({ type: "upserted", flow })),
          ),
        );
      }),
    ),
  } satisfies TeamFlowStore["Service"];
});

export const layer = Layer.effect(TeamFlowStore, make);
