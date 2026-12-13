# Announce a fork release on Telegram

Prepare `docs/release-notes/<tag>.md` in the release PR on `TemMax/t3code`. Write in English
for people using the app. Check the changes since the last **desktop** tag, including any
intervening fork builds, so a change gets announced once. Use the fork's GitHub releases to
identify the commits. A local tag with the same name can point to upstream.

- **Fork-only** ([example](../release-notes/v0.1.16-fork.2.md)). Use `## ✨ What's new`,
  `## 🛠️ Fixes` or both. Include only changes to the fork.
- **Upstream merge** ([example](../release-notes/v0.1.16.md)). Read the upstream release notes
  for that tag. Start with `## ✨ From upstream` and summarize the highlights in a few sentences.
  Add `## 🛠️ In this fork` only if this build also has new fork changes.

Use paragraphs, bullets and **bold**. Leave out the title, HTML and download links. The job
adds links for macOS, Windows, iOS (TestFlight), GitHub and, on merges, the full upstream
notes. It adds an APK only when a published Android build matches the desktop commit.

Every announcement uses the Friends group's public TestFlight invitation, even when the
iOS build ships separately. If the link changes, update the repository's Actions variable
`TESTFLIGHT_PUBLIC_URL` with the new `https://testflight.apple.com/join/…` link and preview
again. The link appears in the public run summary.

## Preview and post

After checking the live update, open **Actions → Fork Telegram → Run workflow** on `main`.
Enter the latest stable desktop tag with its `v` and leave **confirm** blank. The public run
summary shows the message and links. The job checks the bot's channel permissions without
posting. The build, release and push workflows never send a Telegram message.

After the owner approves the post, start a new run with the same tag and paste the summary's
`send-…` code into **confirm**. A change to the message, buttons, channel or bot requires a new
preview. Re-running a publish job is blocked. A fresh dispatch with the same code can post
again, so check the channel first if delivery was uncertain.

Keep `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` in the repository's Actions secrets.
The bot needs permission to post in the channel. The ID can be a public handle starting
with `@` or a numeric channel ID starting with `-100`.
