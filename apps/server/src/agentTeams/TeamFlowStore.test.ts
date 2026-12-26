import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthOrchestrationReadScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  MAX_TEAM_FLOWS,
  TeamFlow,
  teamFlowPick,
  type TeamFlowError,
} from "@t3tools/contracts/teamFlow";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { isPersonSession } from "../auth/EnvironmentAuth.ts";
import { RPC_REQUIRED_SCOPES } from "../auth/RpcAuthorization.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TeamFlowStore from "./TeamFlowStore.ts";

const person = { person: true } as const;
const agent = {};

const decodeFlow = Schema.decodeSync(TeamFlow);

const graph = (name: string): TeamFlow =>
  decodeFlow({
    name,
    agents: [
      {
        id: "lead",
        name: "Lead",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
        instructions: "Answer plainly.",
      },
    ],
    entry: "start",
    nodes: [
      { id: "start", name: "Message", kind: "start" },
      { id: "out", name: "Answer", kind: "output", agentId: "lead", context: "thread" },
    ],
    edges: [{ from: "start", to: "out", kind: "next" }],
  });

/** The same team with a text-only lead: it needs the execution format. */
const textGraph = (name: string): TeamFlow => {
  const base = graph(name);
  return decodeFlow({
    ...base,
    agents: base.agents.map((agent) => ({ ...agent, execution: "text" })),
    nodes: base.nodes.map((node) =>
      node.kind === "output" ? { ...node, context: "fresh" } : node,
    ),
  });
};

// How a server before the execution format reads a version file.
const decodeOldVersionFile = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ format: Schema.Literal(1), version: Schema.Unknown })),
);

/** A server booted on `baseDir`; providing it again over the same folder is a restart. */
const boot = (
  baseDir: string,
  settings: Parameters<typeof ServerSettings.layerTest>[0] = {},
  policy?: Parameters<typeof ServerSettings.layerTest>[1],
) =>
  TeamFlowStore.layer.pipe(
    Layer.provide(ServerSettings.layerTest({ enableAgentTeams: true, ...settings }, policy)),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)),
    Layer.fresh,
  );

const tempDir = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.makeTempDirectoryScoped({ prefix: "t3code-team-flows-test-" });
});

const reason = <A>(effect: Effect.Effect<A, TeamFlowError>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.reason),
  );

const store = TeamFlowStore.TeamFlowStore;

it.layer(NodeServices.layer)("TeamFlowStore", (it) => {
  it.effect("keeps every version immutable, across a failed CAS and a restart", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dir = yield* tempDir;
        const { v1, v2 } = yield* Effect.gen(function* () {
          const flows = yield* store;
          const v1 = yield* flows.publish({ graph: graph("Team") }, person);
          assert.equal(v1.version.version, 1);
          const v2 = yield* flows.publish(
            { graph: graph("Team v2"), id: v1.summary.id, expectedVersion: 1 },
            person,
          );
          assert.equal(v2.version.version, 2);

          // A client still editing version 1 cannot publish over version 2.
          const stale = yield* flows
            .publish({ graph: graph("Stale"), id: v1.summary.id, expectedVersion: 1 }, person)
            .pipe(Effect.flip);
          assert.equal(stale.reason, "conflict");
          assert.equal(stale.currentVersion, 2);
          assert.equal(
            yield* reason(flows.publish({ graph: graph("No base"), id: v1.summary.id }, person)),
            "conflict",
          );
          return { v1, v2 };
        }).pipe(Effect.provide(boot(dir)));

        yield* Effect.gen(function* () {
          const flows = yield* store;
          assert.deepEqual(yield* flows.get(v1.summary.id, 1), v1.version);
          assert.deepEqual(yield* flows.get(v1.summary.id, 2), v2.version);
          assert.equal(yield* reason(flows.get(v1.summary.id, 3)), "not-found");
          const history = yield* flows.history(v1.summary.id);
          assert.deepEqual(
            history.versions.map((info) => [info.version, info.name]),
            [
              [2, "Team v2"],
              [1, "Team"],
            ],
          );
          assert.deepEqual(yield* flows.list, [v2.summary]);
          // Summaries carry no agents, models or instructions.
          assert.notInclude(JSON.stringify(yield* flows.list), "Answer plainly");
        }).pipe(Effect.provide(boot(dir)));
      }),
    ),
  );

  it.effect("loses no publication to another process that wrote the same version first", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dir = yield* tempDir;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { first, folder } = yield* Effect.gen(function* () {
          const flows = yield* store;
          const { teamFlowsDir } = yield* ServerConfig.ServerConfig;
          const first = yield* flows.publish({ graph: graph("Team") }, person);
          const folder = path.join(teamFlowsDir, first.summary.id);
          // The other process's version 2 lands after this server read the folder.
          const raw = yield* fs.readFileString(path.join(folder, "v000001.json"));
          yield* fs.writeFileString(
            path.join(folder, "v000002.json"),
            raw.replace('"version":1', '"version":2'),
          );
          const lost = yield* flows
            .publish({ graph: graph("Mine"), id: first.summary.id, expectedVersion: 1 }, person)
            .pipe(Effect.flip);
          assert.equal(lost.reason, "conflict");
          assert.equal(lost.currentVersion, 2);
          return { first, folder };
        }).pipe(Effect.provide(boot(dir)));
        const written = yield* fs.readDirectory(folder);
        assert.deepEqual(written.toSorted(), ["v000001.json", "v000002.json"]);
        assert.include(
          yield* fs.readFileString(path.join(folder, "v000001.json")),
          first.version.publishedAt,
        );
        yield* fs.writeFileString(path.join(folder, "v000002.json"), "{}");
        yield* Effect.gen(function* () {
          const flows = yield* store;
          assert.deepEqual(yield* flows.get(first.summary.id, 1), first.version);
          const history = yield* flows.history(first.summary.id);
          assert.deepEqual(history.summary, first.summary);
          assert.deepEqual(
            history.versions.map((info) => info.version),
            [1],
          );
          const publish = flows.publish(
            { graph: graph("New"), id: first.summary.id, expectedVersion: 1 },
            person,
          );
          assert.equal(yield* reason(publish), "storage");
        }).pipe(Effect.provide(boot(dir)));
      }),
    ),
  );

  it.effect("keeps text-only agents from old clients, older servers and across restarts", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dir = yield* tempDir;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const current = { formatVersion: 2 };
        const { text, plain, folder } = yield* Effect.gen(function* () {
          const flows = yield* store;
          const { teamFlowsDir } = yield* ServerConfig.ServerConfig;
          const text = yield* flows.publish({ graph: textGraph("Text") }, person);
          const plain = yield* flows.publish({ graph: graph("Plain") }, person);
          const folder = (id: string) => path.join(teamFlowsDir, id);
          const raw = (id: string) => fs.readFileString(path.join(folder(id), "v000001.json"));

          // Only the extended file changes format, so older servers refuse just that one.
          const textFile = yield* raw(text.summary.id);
          assert.throws(() => decodeOldVersionFile(textFile));
          assert.equal(decodeOldVersionFile(yield* raw(plain.summary.id)).format, 1);

          // Runs read every version as it is; an old client is refused, a current one is not.
          assert.equal((yield* flows.get(text.summary.id, 1)).graph.agents[0]?.execution, "text");
          const refused = yield* flows.get(text.summary.id, 1, {}).pipe(Effect.flip);
          assert.equal(refused.reason, "forbidden");
          assert.include(refused.detail, "Update T3 Code");
          assert.deepEqual(yield* flows.get(text.summary.id, 1, current), text.version);
          assert.deepEqual(yield* flows.get(plain.summary.id, 1, {}), plain.version);

          // An old client cannot publish over the text team, even knowing the latest number.
          const blind = { graph: graph("Old"), id: text.summary.id, expectedVersion: 1 };
          assert.equal(yield* reason(flows.publish(blind, person)), "forbidden");
          assert.equal((yield* flows.history(text.summary.id)).versions.length, 1);
          // Plain teams keep the old read-write path.
          const legacy = yield* flows.publish(
            { graph: graph("Plain v2"), id: plain.summary.id, expectedVersion: 1 },
            person,
          );
          assert.equal(legacy.version.version, 2);
          return { text, plain, folder };
        }).pipe(Effect.provide(boot(dir)));

        yield* Effect.gen(function* () {
          const flows = yield* store;
          assert.deepEqual(yield* flows.get(text.summary.id, 1), text.version);
          assert.equal(
            yield* reason(
              flows.publish(
                { graph: graph("Old"), id: text.summary.id, expectedVersion: 1 },
                person,
              ),
            ),
            "forbidden",
          );
          // A current client may replace the text team with a plain version; then old ones may too.
          const next = yield* flows.publish(
            { graph: graph("Plain now"), id: text.summary.id, expectedVersion: 1, ...current },
            person,
          );
          assert.equal(next.version.version, 2);
          assert.equal(
            (yield* flows.publish(
              { graph: graph("Old again"), id: text.summary.id, expectedVersion: 2 },
              person,
            )).version.version,
            3,
          );
          assert.equal(yield* reason(flows.get(text.summary.id, 1, {})), "forbidden");
        }).pipe(Effect.provide(boot(dir)));

        // A newest file of a format this server does not know reads as unreadable after restart.
        const known = yield* fs.readFileString(path.join(folder(plain.summary.id), "v000002.json"));
        yield* fs.writeFileString(
          path.join(folder(plain.summary.id), "v000003.json"),
          known.replace('"format":1', '"format":5').replace('"version":2', '"version":3'),
        );
        yield* Effect.gen(function* () {
          const flows = yield* store;
          const summary = (yield* flows.list).find((flow) => flow.id === plain.summary.id);
          assert.equal(summary?.version, 2);
          assert.equal(yield* reason(flows.get(plain.summary.id, 3, current)), "storage");
          const over = { graph: graph("Over"), id: plain.summary.id, ...current };
          assert.equal(
            yield* reason(flows.publish({ ...over, expectedVersion: 2 }, person)),
            "storage",
          );
          assert.equal(
            yield* reason(flows.publish({ ...over, expectedVersion: 3 }, person)),
            "storage",
          );
        }).pipe(Effect.provide(boot(dir)));
      }),
    ),
  );

  it.effect("refuses writes without a person's session and invalid graphs", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dir = yield* tempDir;
        yield* Effect.gen(function* () {
          const flows = yield* store;
          assert.equal(yield* reason(flows.publish({ graph: graph("Team") }, agent)), "forbidden");
          const published = yield* flows.publish({ graph: graph("Team") }, person);
          assert.equal(yield* reason(flows.archive(published.summary.id, agent)), "forbidden");
          const broken = { ...graph("Broken"), entry: "out" };
          const invalid = yield* flows.publish({ graph: broken }, person).pipe(Effect.flip);
          assert.equal(invalid.reason, "invalid");
          assert.isAbove(invalid.issues?.length ?? 0, 0);
          assert.equal((yield* flows.list).length, 1);
        }).pipe(Effect.provide(boot(dir)));

        for (const blocked of [
          boot(dir, { enableAgentTeams: false }),
          boot(dir, {}, { organization: "Acme", lockedSettings: ["agentTeams"] }),
        ]) {
          yield* Effect.gen(function* () {
            const flows = yield* store;
            const [team] = yield* flows.list;
            assert.equal(
              yield* reason(flows.publish({ graph: graph("New") }, person)),
              "forbidden",
            );
            assert.equal(yield* reason(flows.archive(team!.id, person)), "forbidden");
            assert.equal(yield* reason(flows.restore(team!.id, person)), "forbidden");
          }).pipe(Effect.provide(blocked));
        }

        // Agent and CLI tokens carry the bot device type; MCP approvals an approval subject.
        const bot = { subject: "browser", client: { deviceType: "bot" } };
        assert.isFalse(isPersonSession(bot));
        assert.isFalse(isPersonSession({ subject: "cli-issued-session", client: {} }));
        assert.isFalse(isPersonSession({ subject: "mcp-approval:full", client: {} }));
        assert.isTrue(isPersonSession({ subject: "browser", client: { deviceType: "desktop" } }));
        assert.isTrue(isPersonSession({ subject: "one-time-token", client: {} }));

        assert.equal(RPC_REQUIRED_SCOPES[WS_METHODS.teamFlowsPublish], AuthSettingsWriteScope);
        assert.equal(RPC_REQUIRED_SCOPES[WS_METHODS.teamFlowsArchive], AuthSettingsWriteScope);
        assert.equal(RPC_REQUIRED_SCOPES[WS_METHODS.teamFlowsRestore], AuthSettingsWriteScope);
        assert.equal(RPC_REQUIRED_SCOPES[WS_METHODS.teamFlowsGet], AuthOrchestrationReadScope);
      }),
    ),
  );

  it.effect("archives without losing versions and restores", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dir = yield* tempDir;
        const id = yield* Effect.gen(function* () {
          const flows = yield* store;
          const published = yield* flows.publish({ graph: graph("Team") }, person);
          const archived = yield* flows.archive(published.summary.id, person);
          assert.isNotNull(archived.archivedAt);
          assert.equal(
            yield* reason(
              flows.publish(
                { graph: graph("Next"), id: published.summary.id, expectedVersion: 1 },
                person,
              ),
            ),
            "archived",
          );
          assert.deepEqual(yield* flows.get(published.summary.id, 1), published.version);
          return published.summary.id;
        }).pipe(Effect.provide(boot(dir)));

        yield* Effect.gen(function* () {
          const flows = yield* store;
          assert.isNotNull((yield* flows.list)[0]?.archivedAt);
          let current = id;
          for (let i = 0; i < MAX_TEAM_FLOWS; i += 1) {
            current = (yield* flows.publish({ graph: graph(`Team ${i}`) }, person)).summary.id;
          }
          assert.equal(yield* reason(flows.publish({ graph: graph("Extra") }, person)), "full");
          assert.equal(yield* reason(flows.restore(id, person)), "full");
          yield* flows.archive(current, person);
          const restored = yield* flows.restore(id, person);
          assert.isNull(restored.archivedAt);
          const next = yield* flows.publish(
            { graph: graph("Next"), id, expectedVersion: 1 },
            person,
          );
          assert.equal(next.version.version, 2);
        }).pipe(Effect.provide(boot(dir)));
      }),
    ),
  );

  it.effect("keeps a team's editor chat across a restart and a new version", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dir = yield* tempDir;
        const chat = ThreadId.make("chat-thread");
        const id = yield* Effect.gen(function* () {
          const flows = yield* store;
          const published = yield* flows.publish({ graph: graph("Team") }, person);
          assert.isNull(yield* flows.editorChat(published.summary.id));
          assert.equal(yield* reason(flows.setEditorChat("missing", chat)), "not-found");
          yield* flows.setEditorChat(published.summary.id, chat);
          return published.summary.id;
        }).pipe(Effect.provide(boot(dir)));

        yield* Effect.gen(function* () {
          const flows = yield* store;
          yield* flows.publish({ graph: graph("Next"), id, expectedVersion: 1 }, person);
          assert.deepEqual(yield* flows.editorChat(id), chat);
          assert.deepEqual([...(yield* flows.editorChatThreads)], [[chat, id]]);
          yield* flows.setEditorChat(id, null);
          assert.deepEqual([...(yield* flows.editorChatThreads)], []);
          assert.equal((yield* flows.history(id)).versions.length, 2);
        }).pipe(Effect.provide(boot(dir)));
      }),
    ),
  );

  it.effect("keeps each environment's library its own", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const here = yield* tempDir;
        const there = yield* tempDir;
        const published = yield* Effect.gen(function* () {
          return yield* (yield* store).publish({ graph: graph("Here") }, person);
        }).pipe(Effect.provide(boot(here)));
        yield* Effect.gen(function* () {
          const flows = yield* store;
          assert.deepEqual(yield* flows.list, []);
          assert.equal(yield* reason(flows.get(published.summary.id, 1)), "not-found");
        }).pipe(Effect.provide(boot(there)));
      }),
    ),
  );

  it.effect("streams a snapshot and then each change", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dir = yield* tempDir;
        yield* Effect.gen(function* () {
          const flows = yield* store;
          const events = yield* Effect.forkChild(
            flows.subscribe.pipe(Stream.take(3), Stream.runCollect),
            { startImmediately: true },
          );
          const published = yield* flows.publish({ graph: graph("Team") }, person);
          yield* flows.archive(published.summary.id, person);
          const seen = Array.from(yield* Fiber.join(events));
          assert.deepEqual(
            seen.map((event) => event.type),
            ["snapshot", "upserted", "upserted"],
          );
          const last = seen[2];
          assert.isTrue(last?.type === "upserted" && last.flow.archivedAt !== null);
        }).pipe(Effect.provide(boot(dir)));
      }),
    ),
  );

  it.effect(
    "publishes a named team once and keeps its identity across versions, archive and restart",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const dir = yield* tempDir;
          const source = {
            id: "team-1",
            name: "Reviewers",
            members: [
              {
                role: "review" as const,
                name: "Reviewer",
                required: false,
                modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
              },
            ],
          };
          const start = () => boot(dir, { agentTeams: [source] });
          const input = { graph: graph("New name"), migrateFrom: source };
          const id = yield* Effect.gen(function* () {
            const flows = yield* store;
            for (const stale of [
              { ...source, name: "Renamed" },
              { ...source, id: "gone" },
            ]) {
              assert.equal(
                yield* reason(flows.publish({ ...input, migrateFrom: stale }, person)),
                "conflict",
              );
            }
            assert.deepEqual(yield* flows.list, []);
            const first = yield* flows.publish(input, person);
            assert.equal(first.summary.migratedFrom, source.id);
            assert.equal(yield* reason(flows.publish(input, person)), "conflict");
            const next = yield* flows.publish(
              { id: first.summary.id, expectedVersion: 1, graph: graph("Again") },
              person,
            );
            assert.equal(next.version.migratedFrom, source.id);
            yield* flows.archive(first.summary.id, person);
            return first.summary.id;
          }).pipe(Effect.provide(start()));
          yield* Effect.gen(function* () {
            const flows = yield* store;
            const list = yield* flows.list;
            assert.equal(list.length, 1);
            assert.equal(list[0]!.migratedFrom, source.id);
            assert.equal(list[0]!.id, id);
            assert.equal(yield* reason(flows.publish(input, person)), "conflict");
          }).pipe(Effect.provide(start()));
        }),
      ),
  );

  it.effect("refuses a version whose pick a named team saved before already uses", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dir = yield* tempDir;
        const published = yield* Effect.gen(function* () {
          return yield* (yield* store).publish({ graph: graph("Team") }, person);
        }).pipe(Effect.provide(boot(dir)));
        const legacy = {
          id: teamFlowPick(published.summary.id, 2),
          name: "Legacy",
          members: [
            {
              role: "review" as const,
              name: "R",
              modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
              required: false,
            },
          ],
        };
        yield* Effect.gen(function* () {
          const flows = yield* store;
          assert.equal(
            yield* reason(
              flows.publish(
                { graph: graph("Next"), id: published.summary.id, expectedVersion: 1 },
                person,
              ),
            ),
            "conflict",
          );
          assert.equal((yield* flows.history(published.summary.id)).versions.length, 1);
        }).pipe(Effect.provide(boot(dir, { agentTeams: [legacy] })));
      }),
    ),
  );
});
