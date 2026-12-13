# Preferences sync

Preferences sync keeps your personal preferences the same on every device you use. It is off by
default, and each device opts in separately.

## Turn it on

On web and desktop, open **Settings → General → Sync** and turn on **Sync preferences across
devices**. On mobile, open **Settings → Connections** and turn on **Sync preferences**.

If no server holds synced preferences yet, the device shares its own. If one does, the device
asks which to keep:

- **Use synced settings**: this device takes the shared preferences.
- **Use this device's settings**: every device takes this device's preferences.

**Cancel** leaves sync off.

## What syncs

On every device: the theme, light and dark themes and appearance mode, tool call visibility,
follow-up behavior, math rendering, project grouping, the working shelf, the boring sidebar,
whether usage limits show what is used or what is left, and the interface language.

On computers also: appearance, font sizes, composer and chat, sidebar and thread row layout,
thread details, diffs, HTML preview width, where side threads open, notifications,
confirmations, screen reader, voice, pull request and load-balancing preferences, and custom
themes.

Phones also receive your custom themes and list them in **Settings → Appearance**. A
phone never changes or deletes them on your other devices.

Per operating system: font families, font smoothing and the last editor.

On desktop also: the built-in browser, SnapShot, thread pop-out windows, quit and update
preferences.

Never synced: microphones, read aloud (its voice belongs to the device), whether SnapShot is on,
browser profiles, the diff scope you last picked to review, and a phone's font sizes, fonts, tab
bar and thread card layout. Model favorites and model order already live in each server's settings.

## Status

- **Waiting for a server**: no server has answered yet.
- **No connected server supports sync**: your servers are older, or your pairings do not have
  settings access.
- **Syncing through**: the servers in use.

## Good to know

- Only pairings that may change settings take part.
- A device that was offline catches up when it reconnects.
- For each preference, the newest change wins.
- Older servers do not sync.
- Two servers exchange preferences only while one device is connected to both.
