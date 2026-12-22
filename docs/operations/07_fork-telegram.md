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
adds links for macOS, Windows, Linux (AppImage and `.deb` for x64 and ARM64), iOS
(TestFlight), GitHub and, on merges, the full upstream notes. It adds an APK only when
a published Android build matches the desktop commit.

Every announcement uses the Friends group's public TestFlight invitation, even when the
iOS build ships separately. If the link changes, update the repository's Actions variable
`TESTFLIGHT_PUBLIC_URL` with the new `https://testflight.apple.com/join/…` link and preview
again. The link appears in the public run summary.

## Automatic posting

Start **Fork release** on `main`. By default the post waits for macOS, Windows, Linux,
Android and iOS. Choose `android`, `ios` or `none` under **mobile** if only one mobile build or
neither is planned. The selection controls what Telegram waits for. Start each planned
mobile release separately, using the same commit as the desktop release.

- Run **Fork Android Release** to publish the APK.
- Run `scripts/fork-ios-testflight.sh <commit>` with GitHub CLI signed in. After the upload
  the script records the build number on that commit. Distribute the build to **Friends**
  as usual. The job checks App Store Connect for the exact build in external testing with
  that group and the configured public invitation. Uploading alone does not count.

**Fork Telegram** checks after successful desktop and Android runs and twice an hour for
late publications, including Apple approval. Only a new desktop release on `main` queues
a post. The job considers only the latest release. Replacing assets or publishing a
mobile build on its own does not create another announcement.

To announce before Apple approves the iOS build, say in the notes that iOS is still in review
and merge them. Then run **Fork Telegram** on `main` with the desktop tag and
**post_without_ios**. It sends the queued post once, and the approval does not send another.

## Preview and recovery

To build Linux packages for an existing release, select **linux_only** in **Fork release**
and enter the version without the `v`. This builds the tagged source on both architectures
and leaves the packages and update manifests in the run's artifacts. It skips publishing
and queues no announcement. Upload only missing files to the matching release.

Run **Fork Telegram** manually on `main` with the latest stable desktop tag including its
`v`. Optionally enter an iOS build number to check Friends access. The public run summary
shows the post and links. Without **post_without_ios**, a manual run checks the bot's channel
permissions and never sends.

If publication stalls, check the last **Fork Telegram** run and the release commit's
`Fork Telegram/<tag>` status. Missing notes, builds or permissions are checked again on
schedule. If the status says **Sending to Telegram** after a job has stopped or **Check
Telegram before retrying**, inspect the channel first. The bot will not resend after an
uncertain delivery. If no post arrived, use the preview to publish it by hand.

Keep `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` in the repository's Actions secrets.
The bot needs permission to post in the channel. The ID can be a public handle starting
with `@` or a numeric channel ID starting with `-100`.
The TestFlight check uses the existing Apple API key from the macOS release job. It needs
read access to the fork's builds and beta groups in App Store Connect.
