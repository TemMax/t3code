import { describe, expect, it } from "vite-plus/test";

import { stashEntrySnippet } from "./ComposerStashMenu";

const entry = (prompt: string) => ({
  id: "stash-1",
  createdAt: "2026-10-01T00:00:00.000Z",
  prompt,
  attachments: [],
  droppedImageNames: [],
});

describe("stashEntrySnippet", () => {
  it("counts a server summary's images and files", () => {
    const attachment = (type: "image" | "file", id: string) => ({
      type,
      id,
      attachmentId: `stash-${id}`,
      name: `${id}.bin`,
      mimeType: type === "image" ? "image/png" : "text/plain",
      sizeBytes: 1,
    });
    const summary = (attachments: ReadonlyArray<ReturnType<typeof attachment>>) => ({
      ...entry(""),
      attachments,
      unreadableImageNames: [],
      droppedFileNames: [],
    });
    const text = (...attachments: ReturnType<typeof attachment>[]) =>
      stashEntrySnippet(summary(attachments)).text;
    expect(text(attachment("image", "a"), attachment("image", "b"))).toBe("(2 images)");
    expect(text(attachment("file", "notes"))).toBe("(1 file)");
    expect(text(attachment("image", "a"), attachment("file", "notes"))).toBe("(2 attachments)");
  });
});
