import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type {
  ProviderTextGeneration,
  TeamFlowTextGenerationInput,
} from "@t3tools/provider-core/server/textGeneration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TeamFlowExecution from "./TeamFlowExecution.ts";

const codex = ProviderInstanceId.make("codex");
const model = { instanceId: codex, model: "gpt-5.4" };
const projectId = ProjectId.make("project:exec");

const snapshot: ServerProvider = {
  instanceId: codex,
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  status: "ready",
  auth: { status: "authenticated" },
  version: "1.0.0",
  checkedAt: "1970-01-01T00:00:00Z",
  models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
} as unknown as ServerProvider;

const instanceWith = (textGeneration: Partial<ProviderTextGeneration>) =>
  ({
    instanceId: codex,
    driverKind: snapshot.driver,
    displayName: "Codex",
    enabled: true,
    snapshot: { getSnapshot: Effect.succeed(snapshot) },
    textGeneration,
  }) as unknown as ProviderInstance;

const serviceLayer = (
  instance: ProviderInstance,
  root: string,
  settings: Parameters<typeof ServerSettings.layerTest>[0] = { enableAgentTeams: true },
  policy?: Parameters<typeof ServerSettings.layerTest>[1],
) =>
  TeamFlowExecution.layer.pipe(
    Layer.provide(
      Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
        getInstance: (id) => Effect.succeed(id === codex ? instance : undefined),
        listInstances: Effect.succeed([instance]),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.never,
      }),
    ),
    Layer.provide(
      Layer.succeed(ProjectService.ProjectService, {
        getById: (id: ProjectId) =>
          Effect.succeed(
            id === projectId ? Option.some({ id, workspaceRoot: root }) : Option.none(),
          ),
      } as unknown as ProjectService.ProjectService["Service"]),
    ),
    Layer.provide(ServerSettings.layerTest(settings, policy)),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3code-team-flow-execution-" }),
    ),
    Layer.provide(NodeServices.layer),
    Layer.fresh,
  );

/** A project folder with one executable script that prints its argv and stdin. */
const project = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-team-flow-exec-" });
  yield* fs.makeDirectory(path.join(root, "bin"));
  const write = (relative: string, body: string) =>
    Effect.gen(function* () {
      yield* fs.writeFileString(path.join(root, relative), body);
      yield* fs.chmod(path.join(root, relative), 0o755);
    });
  yield* write("bin/echo.sh", `#!/bin/sh\nprintf '%s|' "$@"\ncat\n`);
  yield* write("bin/fail.sh", `#!/bin/sh\necho "token sk-live-secret at /home/user" >&2\nexit 3\n`);
  yield* write("bin/touch.sh", `#!/bin/sh\ntouch ran\n`);
  return { root, fs, path };
});

const thread = { projectId, worktreePath: null } as const;
const execution = TeamFlowExecution.TeamFlowExecution;

describe("TeamFlowExecution", () => {
  it.live("answers in an empty folder of its own, with exactly the selected model", () =>
    Effect.gen(function* () {
      const { root, fs } = yield* project;
      const calls: TeamFlowTextGenerationInput[] = [];
      const instance = instanceWith({
        generateTeamFlowText: (input) => {
          calls.push(input);
          return Effect.succeed({
            text: "Plain answer.",
            usage: { inputTokens: 12, cachedInputTokens: 4, outputTokens: 3, requests: 1 },
          });
        },
      });
      const service = yield* execution.pipe(Effect.provide(serviceLayer(instance, root)));
      const reply = yield* service.answer({ projectId, modelSelection: model, prompt: "Hi." });
      assert.deepEqual(reply, {
        text: "Plain answer.",
        usage: { inputTokens: 12, cachedInputTokens: 4, outputTokens: 3, requests: 1 },
      });
      const call = calls[0]!;
      assert.deepEqual(call.modelSelection, model);
      assert.isFalse("outputSchema" in call, "a plain step asks for no schema");
      assert.notEqual(call.cwd, root, "never the project folder");
      assert.isFalse(call.cwd.startsWith(root));
      assert.deepEqual(yield* fs.readDirectory(call.cwd), []);
      const schema = { type: "object", properties: {}, required: [] } as const;
      yield* service.answer({
        projectId,
        modelSelection: model,
        prompt: "Hi.",
        outputSchema: schema,
      });
      assert.deepEqual(calls[1]!.outputSchema, schema);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("refuses a provider without tool-free answers and keeps a CLI's raw output out", () =>
    Effect.gen(function* () {
      const { root } = yield* project;
      const none = yield* execution.pipe(Effect.provide(serviceLayer(instanceWith({}), root)));
      assert.include(
        (yield* none.textProblem(model, projectId)) ?? "",
        "cannot answer with its tools turned off",
      );
      const refused = yield* Effect.flip(
        none.answer({ projectId, modelSelection: model, prompt: "Hi." }),
      );
      assert.include(refused.reason, "cannot answer with its tools turned off");
      const failing = yield* execution.pipe(
        Effect.provide(
          serviceLayer(
            instanceWith({
              generateTeamFlowText: () =>
                Effect.fail(
                  new TextGenerationError({
                    operation: "generateTeamFlowText",
                    detail: "Codex CLI command failed: token sk-live-secret at /home/user",
                  }),
                ),
            }),
            root,
          ),
        ),
      );
      assert.isUndefined(yield* failing.textProblem(model, projectId));
      const failed = yield* Effect.flip(
        failing.answer({ projectId, modelSelection: model, prompt: "Hi." }),
      );
      assert.equal(failed.reason, "Codex CLI command failed.");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("runs an approved script in the thread's folder with data on stdin only", () =>
    Effect.gen(function* () {
      const { root } = yield* project;
      const service = yield* execution.pipe(Effect.provide(serviceLayer(instanceWith({}), root)));
      // The folder is no Git checkout: an unchanged local file runs as it was pinned.
      const pins = yield* service.pinScripts({
        thread,
        paths: ["bin/echo.sh", "bin/fail.sh", "bin/missing.sh"],
      });
      assert.deepEqual(
        pins.map((pin) => pin.path),
        ["bin/echo.sh", "bin/fail.sh"],
        "a file that is not there gets no pin",
      );
      for (const pin of pins) assert.match(pin.sha256, /^[0-9a-f]{64}$/);
      const sha256 = (path: string) => pins.find((pin) => pin.path === path)?.sha256;
      const stdin = JSON.stringify({ request: "$(touch pwned)", inputs: [] });
      const out = yield* service.runScript({
        thread,
        script: { path: "bin/echo.sh", args: ["a b", "$(id)"] },
        stdin,
        sha256: sha256("bin/echo.sh"),
      });
      assert.equal(out, `a b|$(id)|${stdin}`);
      // A failed script's stderr stays out of what the run shows.
      const failed = yield* Effect.flip(
        service.runScript({
          thread,
          script: { path: "bin/fail.sh" },
          stdin: "{}",
          sha256: sha256("bin/fail.sh"),
        }),
      );
      assert.equal(failed.reason, "The script exited with code 3.");
      assert.notInclude(failed.reason, "sk-live-secret");
      // A run from before pins, or a pin of other contents, runs nothing.
      const unpinned = yield* Effect.flip(
        service.runScript({
          thread,
          script: { path: "bin/echo.sh" },
          stdin: "{}",
          sha256: undefined,
        }),
      );
      assert.include(unpinned.reason, "Send the message again");
      const other = yield* Effect.flip(
        service.runScript({
          thread,
          script: { path: "bin/echo.sh" },
          stdin: "{}",
          sha256: sha256("bin/fail.sh"),
        }),
      );
      assert.include(other.reason, "changed after this run began");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("runs nothing for a fenced link, an organization's limits or teams turned off", () =>
    Effect.gen(function* () {
      const { root, fs, path } = yield* project;
      const run = (
        layer: ReturnType<typeof serviceLayer>,
        linkOrigin?: { sessionId: string; label: string },
      ) =>
        execution.pipe(
          Effect.flatMap((service) =>
            Effect.flip(
              service.runScript({
                thread: { ...thread, ...(linkOrigin === undefined ? {} : { linkOrigin }) },
                script: { path: "bin/touch.sh" },
                stdin: "{}",
                sha256: "0".repeat(64),
              }),
            ),
          ),
          Effect.map((error) => error.reason),
          Effect.provide(layer),
          Effect.orDie,
        );
      const plain = serviceLayer(instanceWith({}), root);
      assert.include(
        yield* run(plain, { sessionId: "link", label: "Laptop" }),
        "cannot run commands here",
      );
      assert.include(
        yield* run(
          serviceLayer(
            instanceWith({}),
            root,
            { enableAgentTeams: true },
            {
              organization: "Acme",
              lockedSettings: [],
              limits: { maxRuntimeMode: "approval-required" },
            },
          ),
        ),
        "below Full access",
      );
      assert.include(
        yield* run(
          serviceLayer(
            instanceWith({}),
            root,
            { enableAgentTeams: true },
            {
              organization: "Acme",
              lockedSettings: [],
              limits: { worktreeLayoutCommands: false },
            },
          ),
        ),
        "project commands off",
      );
      assert.include(
        yield* run(serviceLayer(instanceWith({}), root, { enableAgentTeams: false })),
        "turned off",
      );
      assert.isFalse(yield* fs.exists(path.join(root, "ran")), "no refused script ran");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
