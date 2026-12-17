import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";
import { androidFor, delivery, gitHub } from "./fork-telegram-release.mjs";

const repo = "https://github.com/TemMax/t3code/releases";
const desktopTag = /^v\d+\.\d+\.\d+(-fork\.\d+)?$/;

function notesFor(tag, notes) {
  const [intro, ...sections] = notes.trim().split(/^## /m);
  if (intro || !sections.length || /[<>]|^#(?!# )/m.test(notes)) {
    throw new Error("Use Markdown sections starting with ## and no HTML.");
  }
  const headings = sections.map((section) => {
    const [heading, ...lines] = section.split("\n");
    if (!lines.join("").trim()) throw new Error("Remove empty release notes sections.");
    return heading.trim();
  });
  if (tag.includes("-fork.")) {
    if (headings.some((h) => !["✨ What's new", "🛠️ Fixes"].includes(h))) {
      throw new Error("A fork-only build takes only What's new and Fixes.");
    }
  } else if (
    headings[0] !== "✨ From upstream" ||
    headings.length > 2 ||
    (headings.length === 2 && headings[1] !== "🛠️ In this fork")
  ) {
    throw new Error("Start with From upstream, optionally followed by In this fork.");
  }
  return notes.trim();
}

export function prepare(tag, latest, releases, readNotes, testFlightUrl) {
  if (
    !desktopTag.test(tag) ||
    latest.tag_name !== tag ||
    latest.draft ||
    latest.prerelease ||
    !latest.published_at
  ) {
    throw new Error("Only the latest published desktop release can be announced.");
  }
  if (!/^https:\/\/testflight\.apple\.com\/join\/[A-Za-z0-9]+$/.test(testFlightUrl)) {
    throw new Error("Set TESTFLIGHT_PUBLIC_URL to the public TestFlight invitation for this app.");
  }
  const version = tag.slice(1);
  const title = "T3 Code " + version + (tag.includes("-fork.") ? "" : " (fork)");
  const body = notesFor(tag, readNotes(tag));
  function download(build, label, name) {
    const asset = build.assets.find((a) => a.name === name && a.state === "uploaded" && a.size > 0);
    if (!asset) throw new Error("Missing release asset " + name);
    return { text: label, url: repo + "/download/" + build.tag_name + "/" + name };
  }
  const desktop = [
    download(latest, "macOS · Apple silicon", "T3-Code-" + version + "-arm64.dmg"),
    download(latest, "Windows x64", "T3-Code-" + version + "-x64.exe"),
  ];
  // Releases from before the Linux builds can still be previewed.
  const linux = latest.assets.some((asset) => asset.name === "latest-linux.yml")
    ? [
        [
          download(latest, "AppImage x64", "T3-Code-x86_64.AppImage"),
          download(latest, "AppImage ARM64", "T3-Code-arm64.AppImage"),
        ],
        [
          download(latest, "Linux x64 · .deb", "T3-Code-" + version + "-amd64.deb"),
          download(latest, "Linux ARM64 · .deb", "T3-Code-" + version + "-arm64.deb"),
        ],
      ]
    : [];
  const android = androidFor(latest, releases);
  const mobile = [{ text: "iOS (TestFlight)", url: testFlightUrl }];
  if (android) {
    mobile.unshift(download(android, "Android APK", "t3code-" + android.tag_name + ".apk"));
  }
  const links = [{ text: "GitHub", url: repo + "/tag/" + tag }];
  if (!tag.includes("-fork.")) {
    links.push({
      text: "Full upstream notes",
      url: "https://github.com/pingdotgg/t3code/releases/tag/" + tag,
    });
  }
  const rows = [desktop, ...linux, mobile, links];
  const heading = "# " + title + "\n\n" + body;
  const preview = [
    heading,
    ...rows.map((row) => row.map(({ text, url }) => "[" + text + "](" + url + ")").join(" · ")),
  ].join("\n\n");
  const buttons = rows.map((row) =>
    [
      '<tg-button-row align="left">',
      ...row.map(
        ({ text, url }) => '<tg-button type="url" url="' + url + '">' + text + "</tg-button>",
      ),
      "</tg-button-row>",
    ].join("\n"),
  );
  const markdown = [heading.replaceAll("&", "&amp;"), ...buttons].join("\n\n");
  const html = heading
    .replaceAll("&", "&amp;")
    .replace(/^#{1,2} (.+)$/gm, "<b>$1</b>")
    .replace(/^- /gm, "• ")
    .replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>");
  if (html.length > 4096) throw new Error("Shorten the notes to fit one Telegram message.");
  return { preview, markdown, html, rows };
}

function telegram(token) {
  return async (method, body) => {
    try {
      const response = await fetch("https://api.telegram.org/bot" + token + "/" + method, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(30000),
      });
      const data = await response.json();
      if (response.ok && data.ok === true) return data.result;
      // Only a definite rejection is safe to retry. A timeout may mean the post is live.
      if (
        method === "sendRichMessage" &&
        data.ok === false &&
        [400, 404].includes(response.status) &&
        response.status === data.error_code
      ) {
        return null;
      }
    } catch {
      // Telegram URLs contain the token. Never print the underlying exception or response.
      throw new Error("No reliable reply to " + method + ". Check the channel before retrying.");
    }
    throw new Error("Telegram rejected " + method + ". Check the bot and its channel permissions.");
  };
}

export async function announce(post, { token, channel, publish }, call = telegram(token)) {
  if (!token || !channel) throw new Error("Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID.");
  const bot = await call("getMe", {});
  const chat = await call("getChat", { chat_id: channel });
  if (chat.type !== "channel") throw new Error("Expected a Telegram channel.");
  const member = await call("getChatMember", { chat_id: chat.id, user_id: bot.id });
  if (member.status !== "administrator" || !member.can_post_messages) {
    throw new Error("The bot needs the Post messages permission for this channel.");
  }
  if (!publish) return "Preview only. The bot can post. Nothing was sent.";
  await publish(async () => {
    const sent = await call("sendRichMessage", {
      chat_id: chat.id,
      rich_message: { markdown: post.markdown },
    });
    if (sent === null) {
      await call("sendMessage", {
        chat_id: chat.id,
        text: post.html,
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
        reply_markup: { inline_keyboard: post.rows },
      });
    }
  });
  return "Posted to Telegram.";
}

if (process.argv[1] && import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  const plan = JSON.parse(NodeFS.readFileSync(env.RUNNER_TEMP + "/announcement.json", "utf8"));
  const post = prepare(
    plan.latest.tag_name,
    plan.latest,
    plan.releases,
    (tag) => NodeFS.readFileSync("docs/release-notes/" + tag + ".md", "utf8"),
    env.TESTFLIGHT_PUBLIC_URL?.trim(),
  );
  NodeFS.appendFileSync(env.GITHUB_STEP_SUMMARY, post.preview + "\n\n---\n\n");
  const result = await announce(post, {
    token: env.TELEGRAM_BOT_TOKEN?.trim(),
    channel: env.TELEGRAM_CHAT_ID?.trim(),
    publish:
      plan.requestId && ["workflow_run", "schedule"].includes(env.GITHUB_EVENT_NAME)
        ? delivery(gitHub(env.GH_TOKEN), plan, env.GITHUB_RUN_ID)
        : undefined,
  });
  NodeFS.appendFileSync(env.GITHUB_STEP_SUMMARY, result + "\n");
  console.log(result);
}
