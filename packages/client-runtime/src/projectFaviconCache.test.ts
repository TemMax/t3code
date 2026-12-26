import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import {
  createProjectFaviconCache,
  createProjectFaviconImageLoader,
  PROJECT_FAVICON_CACHE_MAX_BYTES,
  PROJECT_FAVICON_CACHE_MAX_ENTRIES,
  PROJECT_FAVICON_MAX_DATA_URL_LENGTH,
  projectIconColorFromPixels,
  type ProjectFaviconEntry,
  type ProjectFaviconStorage,
} from "./projectFaviconCache.ts";

const target = { environmentId: EnvironmentId.make("remote"), cwd: "/workspace" };
const url = "https://remote.test/api/assets/token-a/vabc-icon.svg";
const image = "data:image/png;base64,aWNvbg==";
const replacement = "data:image/png;base64,bmV3";
const signal = () => new AbortController().signal;

function fixture() {
  const records = new Map<string, ProjectFaviconEntry>();
  const load = vi.fn(async () => image);
  const readColor = vi.fn(async (): Promise<"blue" | null> => "blue");
  const storage: ProjectFaviconStorage = {
    list: async () => [...records.values()],
    put: async (key, entry) => {
      records.set(key, entry);
    },
    remove: async (key) => {
      records.delete(key);
    },
  };
  return {
    storage,
    load,
    readColor,
    records,
    cache: createProjectFaviconCache({ storage, load, readColor }),
  };
}

describe("persistent project favicon cache", () => {
  it("isolates environments, workspaces, and icon selections", async () => {
    const { cache } = fixture();
    await cache.resolve(target, url, signal());
    expect(cache.peek({ ...target, faviconPath: null })).toBe(image);
    expect(cache.peekColor(target)).toBe("blue");
    expect(cache.peekColor({ ...target, cwd: "/other" })).toBeNull();
    expect(cache.peek({ ...target, faviconPath: "brand.svg" })).toBeNull();
    expect(cache.peek({ ...target, cwd: "/other" })).toBeNull();
    expect(cache.peek({ ...target, environmentId: EnvironmentId.make("other") })).toBeNull();
  });

  it("retries a failed colour read from the cached image without downloading it again", async () => {
    const { cache, load, readColor, records } = fixture();
    readColor.mockRejectedValueOnce(new Error("decoder busy"));
    await cache.resolve(target, url, signal());
    expect(cache.peekColor(target)).toBeNull();
    const rotated = url.replace("token-a", "token-b");
    expect(await cache.resolve(target, rotated, signal())).toBe(image);
    await cache.flush();
    expect(load).toHaveBeenCalledTimes(1);
    expect(readColor).toHaveBeenCalledTimes(2);
    expect(cache.peekColor(target)).toBe("blue");
    expect([...records.values()][0]?.color).toBe("blue");
  });

  it("bounds individual images, total bytes, and entry count in storage", async () => {
    const { cache, load, records } = fixture();
    load.mockResolvedValueOnce(
      `data:image/png;base64,${"a".repeat(PROJECT_FAVICON_MAX_DATA_URL_LENGTH)}`,
    );
    expect(await cache.resolve(target, url, signal())).toBe(url);
    expect(cache.peek(target)).toBeNull();
    const large = `data:image/png;base64,${"a".repeat(PROJECT_FAVICON_MAX_DATA_URL_LENGTH - 32)}`;
    load.mockResolvedValue(large);
    for (let i = 0; i < 40; i++) {
      await cache.resolve({ ...target, cwd: `/large-${i}` }, url, signal());
    }
    await cache.flush();
    expect(
      [...records.values()].reduce((total, entry) => total + entry.dataUrl.length, 0),
    ).toBeLessThanOrEqual(PROJECT_FAVICON_CACHE_MAX_BYTES);
    expect(cache.peek({ ...target, cwd: "/large-0" })).toBeNull();
    expect(cache.peek({ ...target, cwd: "/large-39" })).toBe(large);
    load.mockResolvedValue(image);
    for (let i = 0; i <= PROJECT_FAVICON_CACHE_MAX_ENTRIES; i++) {
      await cache.resolve({ ...target, cwd: `/small-${i}` }, url, signal());
    }
    await cache.flush();
    expect(records.size).toBe(PROJECT_FAVICON_CACHE_MAX_ENTRIES);
    expect(cache.peek({ ...target, cwd: "/small-0" })).toBeNull();
  });

  it("skips corrupt records and tolerates unavailable storage", async () => {
    const corrupt = createProjectFaviconCache({
      storage: {
        list: async () => [
          { ...target, faviconPath: null, revision: "r", dataUrl: image, color: "teal" },
          { ...target, cwd: "/before-colors", faviconPath: null, revision: "r", dataUrl: image },
          {
            ...target,
            cwd: "/broken",
            faviconPath: null,
            revision: "r",
            dataUrl: "not-an-image",
            color: null,
          },
          "garbage",
        ],
        put: async () => {},
        remove: async () => {},
      },
      load: async () => replacement,
      readColor: async () => null,
    });
    await corrupt.hydrate();
    expect(corrupt.peek(target)).toBe(image);
    expect(corrupt.peekColor(target)).toBe("teal");
    expect(corrupt.peek({ ...target, cwd: "/before-colors" })).toBe(image);
    expect(corrupt.peekColor({ ...target, cwd: "/before-colors" })).toBeNull();
    expect(corrupt.peek({ ...target, cwd: "/broken" })).toBeNull();

    const unavailable = createProjectFaviconCache({
      storage: {
        list: async () => {
          throw new Error("storage unavailable");
        },
        put: async () => {
          throw new Error("quota exceeded");
        },
        remove: async () => {
          throw new Error("quota exceeded");
        },
      },
      load: async () => image,
      readColor: async () => {
        throw new Error("decode failed");
      },
    });
    expect(await unavailable.resolve(target, url, signal())).toBe(image);
    await unavailable.flush();
    expect(unavailable.peek(target)).toBe(image);
  });

  it("loads saved icons once storage recovers from a failed read, keeping newer ones", async () => {
    const { storage, records } = fixture();
    const saved = (cwd: string) => ({
      ...target,
      cwd,
      faviconPath: null,
      revision: "old",
      dataUrl: image,
    });
    records.set("target", saved(target.cwd));
    for (let i = 0; i < PROJECT_FAVICON_CACHE_MAX_ENTRIES; i++) {
      records.set(`old-${i}`, saved(`/old-${i}`));
    }
    const blocked = new Error("Project icon cache is blocked.");
    const fresh = "data:image/png;base64,bmV3";
    const cache = createProjectFaviconCache({
      storage: {
        ...storage,
        list: vi.fn(storage.list).mockRejectedValueOnce(blocked),
        put: vi.fn(storage.put).mockRejectedValueOnce(blocked),
      },
      load: async () => fresh,
      readColor: async () => null,
    });
    expect(await cache.resolve(target, url, signal())).toBe(fresh);
    await cache.hydrate();
    expect(cache.peek(target)).toBe(fresh);
    expect(cache.peek({ ...target, cwd: "/old-0" })).toBeNull();
    expect(cache.peek({ ...target, cwd: "/old-1" })).toBe(image);
  });

  it("evicts a stale cached icon when the replacement exceeds cache limits while keeping it on transient failures", async () => {
    const svgHeaders = { "content-type": "image/svg+xml" };
    const fetch = vi.fn(async () => new Response("<svg/>", { headers: svgHeaders }));
    const { storage, records } = fixture();
    const load = createProjectFaviconImageLoader({ fetch, downscale: async () => image });
    const cache = createProjectFaviconCache({ storage, load, readColor: async () => null });
    const urlV2 = url.replace("vabc", "v2");
    const urlV3 = url.replace("vabc-icon.svg", "v3-icon.png");
    const v1DataUrl = await cache.resolve(target, url, signal());
    await cache.flush();
    expect(cache.peek(target)).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(records.size).toBe(1);
    fetch.mockRejectedValueOnce(new Error("offline"));
    expect(await cache.resolve(target, urlV2, signal())).toBe(v1DataUrl);
    expect(cache.peek(target)).toBe(v1DataUrl);
    expect(records.size).toBe(1);
    fetch.mockResolvedValueOnce(
      new Response(new Uint8Array(PROJECT_FAVICON_MAX_DATA_URL_LENGTH), { headers: svgHeaders }),
    );
    expect(await cache.resolve(target, urlV2, signal())).toBe(urlV2);
    await cache.flush();
    expect(cache.peek(target)).toBeNull();
    expect(records.size).toBe(0);
    expect(await cache.resolve(target, url, signal())).toBe(v1DataUrl);
    const largePng = { "content-type": "image/png", "content-length": String(4 * 1024 * 1024 + 1) };
    fetch.mockResolvedValueOnce(new Response(null, { headers: largePng }));
    expect(await cache.resolve(target, urlV3, signal())).toBe(urlV3);
    await cache.flush();
    expect(cache.peek(target)).toBeNull();
    expect(records.size).toBe(0);
  });
});

function pixels(...runs: ReadonlyArray<readonly [count: number, rgba: readonly number[]]>) {
  return runs.flatMap(([count, rgba]) => Array.from({ length: count }, () => rgba).flat());
}

describe("project icon color from pixels", () => {
  it.each([
    { icon: "a solid red square", rgba: pixels([256, [220, 38, 38, 255]]), color: "red" },
    {
      icon: "a blue mark on transparency",
      rgba: pixels([200, [0, 0, 0, 0]], [56, [37, 99, 235, 255]]),
      color: "blue",
    },
    {
      icon: "a green majority beside purple",
      rgba: pixels([150, [22, 163, 74, 255]], [100, [147, 51, 234, 255]]),
      color: "green",
    },
    {
      icon: "a hue between sky and blue",
      rgba: pixels([256, [30, 150, 240, 255]]),
      color: "sky",
    },
    {
      icon: "black and white",
      rgba: pixels([128, [0, 0, 0, 255]], [128, [255, 255, 255, 255]]),
      color: null,
    },
    {
      icon: "a tiny accent on white",
      rgba: pixels([250, [255, 255, 255, 255]], [6, [220, 38, 38, 255]]),
      color: null,
    },
    { icon: "only transparency", rgba: pixels([256, [255, 0, 0, 0]]), color: null },
  ])("names $icon $color", ({ rgba, color }) => {
    expect(projectIconColorFromPixels(rgba)).toBe(color);
  });
});
