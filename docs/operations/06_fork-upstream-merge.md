# Fork: merging an upstream release

TemMax/t3code follows upstream release tags. Fork CI is off, so nothing checks a merge unless
these steps run. Do them before the merge PR is merged.

## 1. Merge the tag

Merge the upstream release tag (not `upstream/main`) on a branch and open a PR to fork `main`,
keeping upstream history with a merge commit.

## 2. Run the fork check

```sh
vp run check:changed <upstream tag>
```

Against the tag, "changed" means everything the fork adds or changes. So this runs typecheck of
those packages and every test beside a fork-changed file, which covers fork features. It also
runs the guards that need a decision when upstream adds something:

- **A new client setting or phone preference** fails the client profile keys test or mobile
  typecheck. Sync it, or add it to the device-only list with its reason
  ([keys](../../packages/client-runtime/src/clientProfile/keys.ts),
  [phone](../../apps/mobile/src/state/client-profile.logic.ts)). Settings already in either list
  are decided and need nothing.
- **Telemetry that came back** fails [`fork-no-telemetry.test.ts`](../../scripts/fork-no-telemetry.test.ts).
  The fork sends none: keep files it deleted deleted, and drop upstream's new events from the
  files it kept ([why](../internals/08_product-analytics.md)). The test knows only today's
  senders, so also read the upstream diff for new outside hosts and reporting SDKs:

  ```sh
  git diff <previous tag> <upstream tag> -- apps packages | grep -E '^\+.*(https://|telemetry|analytics)'
  ```

Browser tests (`*.browser.test.*`) need Playwright's Chromium installed locally.

Some upstream tests fail on a given machine regardless of the fork (for example, Windows packing
tests when the temp folder is inside a hidden folder such as `~/.t3`). Before blaming the fork,
run a failing file in a worktree at the plain upstream tag: a test that fails there too is not a
fork regression.

## 3. Reconcile database migrations

An older build refuses a database that a newer one has migrated (v0.1.17 refuses a
migration history at 188), so going back can lose data. When fork and upstream migrations
overlap:

- Match each migration's ID and name exactly to upstream's. Reconcile a database that already
  ran the fork's version, both when it is opened read-only and when it is written. Never
  `UPDATE` the migration table to a number that does not exist yet.
- Repeat the upgrade and restart test on a copy of a real database.

Updating asks nothing of users: they make no copy before an ordinary update. Before releasing a
build with new migrations, check the automatic protection on a copy of a real database from the
previous fork build:

- The new server opens the migrated database and survives a restart. On a disk that can clone
  files it first keeps a clone in `db-backups`. Elsewhere, or if cloning fails, it upgrades without
  one: a missing backup never stops an update.
- The previous build, started against the migrated copy, refuses it on its own instead of reading
  it. Going back is not automatic.

Count on it for the database only, not attachments or the rest of userdata. Rehearse a restore
apart from the ordinary update, on a separate copy: stop every process that owns that copy, move
the database and its `-wal` and `-shm` files aside, restore the clone and start the previous
build on it. Never leave another database's `-wal` or `-shm` beside the restored file.

## 4. Disable new upstream workflows

Upstream workflows stay disabled in the fork. After the merge lands on `main`:

```sh
gh workflow list -R TemMax/t3code --all
```

Disable anything active whose name does not start with `Fork`.

## 5. Check what tests cannot

On a fork build from the merged `main`:

- Preferences sync: a theme change on desktop reaches the phone, and one on the phone reaches
  desktop.
- The phone shows a server theme (from the server's themes folder).
- The desktop app finds and installs a fork update.
- The Android app finds a new GitHub prerelease and updates itself.

## 6. Prepare the Telegram announcement

Include [the release notes](./07_fork-telegram.md) in the merge PR. Keep the upstream summary
short and put any new fork changes below it. The announcement goes out automatically when
the selected builds are available.
