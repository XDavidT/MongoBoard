# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [0.1.11] - 2026-12-17

### Added
- 🔄 **Connecting retries automatically**: if the server doesn't answer, MongoBoard tries up to 5 times. A spinner shows **"Connecting to … try 2/5"** with the reason the last try failed, and an **✕** button stops connecting at any time. Wrong passwords and invalid settings fail right away instead of retrying.

## [0.1.10] - 2026-12-16

### Added
- 📦 **Export and import**: right-click a connection, database or collection in the sidebar and choose Export… or Import…. A step-by-step wizard asks what to include, the format, whether to compress, and where to save.
- 💾 **BSON dump** in the same layout as `mongodump`, with indexes and collection options, so `mongorestore` can read it too. Or **JSON** (Extended JSON, one document per line like `mongoexport`, or an array). Both can be gzip-compressed. A single collection can be exported to one file, with an optional filter.
- 📥 **Import** MongoBoard or `mongodump` folders and `.json` / `.bson` / `.gz` files. Pick the target database and collection, then skip, replace or drop-and-replace existing data. Indexes and views are rebuilt.
- ⏳ Exports and imports run in the background with a **progress bar** under the toolbar, so you can keep working. Cancel at any time; a cancelled export leaves no partial files.
- 🛡️ Import is blocked on read-only connections, asks before replacing data, and asks again on Production.

## [0.1.9] - 2026-12-07

### Added
- 🔎 **Search while editing**: a Search button in the edit panel, and `⌘F` searches the document being edited whenever the editor is open. Includes next/previous, match case, regex and replace. If you were searching the results, the editor opens with that search already applied.

## [0.1.8] - 2026-12-07

### Fixed
- ✏️ The document editor could go blank or freeze on large documents. It's now a real code editor (CodeMirror) that stays fast with thousands of lines, and adds line numbers, syntax colours, bracket matching, code folding and its own search (`⌘F` while editing).

## [0.1.7] - 2026-12-06

### Fixed
- 🔑 macOS no longer asks for Keychain access after every update. Releases are now signed with the same MongoBoard certificate, so "Always Allow" keeps working across updates. (You'll be asked once more when updating to 0.1.7.)
- Listing connections no longer reads the Keychain; it's only used when connecting, testing or duplicating.

## [0.1.6] - 2026-12-06

### Added
- 🔎 **Find in results** (`⌘F`): search the documents on the current page in the Tree or JSON view, with a match counter, `Enter` / `⌘G` for next and `⇧⌘G` for previous. In the Tree view, collapsed fields open to reveal each match.
- 🖱️ **Right-click menu** on documents and fields: Copy document as JSON (standard Extended JSON), Copy document in shell syntax, Copy value, Copy field path, Copy `_id`, plus Edit / Duplicate / Delete.

## [0.1.5] - 2026-11-22

### Changed
- 🔄 First release delivered through automatic updates (signed `latest.json`).
- "Check for Updates…" no longer shows an error when no update is published; it says you're on the latest version.

## [0.1.4] - 2026-11-22

### Added
- 🔄 **Automatic updates**: MongoBoard checks GitHub Releases shortly after launch and every 6 hours, downloads and installs new versions in the background, then offers **Restart now**. Manual check: **MongoBoard → Check for Updates…**. Updates are signed and verified before installing.

> Install 0.1.4 manually once; every release after it arrives automatically.

## [0.1.3] - 2026-11-22

### Added
- 🗑️ **Drop database** from the sidebar (hover a database → trash icon). You confirm by typing the database name; Production connections show an extra warning. Blocked on read-only connections, and `admin`, `local` and `config` can never be dropped.

## [0.1.2] - 2026-11-22

### Added
- 📋 **Paste a full connection string** into the connection editor (including Studio 3T and Compass exports): the username, password, auth database, mechanism, AWS IAM settings and connection name are filled into their fields, the password goes to the Keychain, Studio 3T-only `3t.*` settings are removed, and the environment tag is guessed from the name.

## [0.1.1] - 2026-11-19

### Changed
- ✏️ Renamed the app from **MongBoard** to **MongoBoard** (repository: XDavidT/MongoBoard). Saved connections and Keychain passwords from 0.1.0 are moved over automatically on first launch.

## [0.1.0] - 2026-11-19

### Added
- 🪟 Main window with an open-connections sidebar (connection → databases → collections), collection tabs and a Quickstart tab with recent connections
- 🗂️ Connection Manager and connection editor as pop-up windows
- 🔑 Username/password (SCRAM) auth with passwords in the macOS Keychain
- ☁️ AWS IAM (`MONGODB-AWS`) auth via the default credential chain or a named AWS profile
- 🏷️ Environment tags, read-only connections and a Production write confirmation
- 🌲 Tree and JSON views, filter / projection / sort / limit and paging
- ✏️ Add, edit, duplicate and delete single documents with a type-preserving shell-JSON editor
- 🌗 Light and dark mode following macOS
- 📦 Universal macOS build (Apple Silicon + Intel) published on GitHub Releases

[0.1.9]: https://github.com/XDavidT/MongoBoard/releases/tag/v0.1.9
[0.1.8]: https://github.com/XDavidT/MongoBoard/releases/tag/v0.1.8
[0.1.7]: https://github.com/XDavidT/MongoBoard/releases/tag/v0.1.7
[0.1.6]: https://github.com/XDavidT/MongoBoard/releases/tag/v0.1.6
[0.1.5]: https://github.com/XDavidT/MongoBoard/releases/tag/v0.1.5
[0.1.4]: https://github.com/XDavidT/MongoBoard/releases/tag/v0.1.4
[0.1.3]: https://github.com/XDavidT/MongoBoard/releases/tag/v0.1.3
[0.1.2]: https://github.com/XDavidT/MongoBoard/releases/tag/v0.1.2
[0.1.1]: https://github.com/XDavidT/MongoBoard/releases/tag/v0.1.1
[0.1.0]: https://github.com/XDavidT/MongoBoard/releases/tag/v0.1.0
