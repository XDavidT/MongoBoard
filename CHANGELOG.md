# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [0.1.14] - 2026-12-30

### Fixed
- ☁️ **AWS IAM works after `aws login`.** Signing in with the AWS CLI's `aws login` writes a `login_session` line to `~/.aws/config`, and MongoBoard failed with "the credentials provider was not properly configured". It now reads these sessions, both with the AWS profile field empty and with a named profile.
- 🔁 AWS credentials refresh while you stay connected. Before, a named profile's credentials were read once, so short-lived ones (`aws login`, SSO) stopped working for new connections after they expired.
- 💬 AWS credential errors now show the underlying reason (for example an expired session) instead of only the first line.

## [0.1.13] - 2026-12-23

### Added
- 💡 **Field autocomplete** in the Filter, Project and Sort boxes. Start typing a key, for example `em` in `users`, and the collection's field names appear, root fields first, then nested paths like `address.city` (quoted for you). `Tab` or `↵` inserts the field and its colon, ↑ / ↓ choose, `Esc` closes, and `⌃Space` opens the list anywhere. In the filter, typing `$` suggests operators (`$in`, `$gt`, `$exists`, `$regex`, `$or`…) with the brackets filled in. Field names come from a random sample of 100 documents plus the page you're looking at, and are kept for a few minutes per collection.

## [0.1.12] - 2026-12-17

### Added
- 📋 **Table view**: a third result view next to Tree and JSON, with one row per document and one column per field. Click ▸ on an object column to open it into sub-columns (`driver.id`, `driver.name`…) and ▾ to close it again; click an array or object cell to see it as a small tree. Drag a column edge to resize it, use ↑ / ↓ to move between rows and ↵ to edit. `⌘F` finds values in the table, and new tabs open in the view you used last.
- 🔗 **Lookups**: a **Lookup** button in the query bar joins another collection into each result (`$lookup`). Choose the collection and the two fields to match, with autocomplete for both and a guess for the local field (`drivers` → `driverId`). Name the joined field, keep only the first match if you like, and add as many lookups as you need. Filter, sort and limit apply to the collection you're browsing; Project applies after the join, so you can pick joined fields too. **Copy as aggregation** copies the pipeline.

### Fixed
- 🧩 With a projection or lookups on, **Edit** and **Duplicate** now load the full stored document first. Before, saving an edit made from projected results could drop the fields the projection hid.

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
