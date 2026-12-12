# Changelog

All notable changes to `@postqueen/node` are listed here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.0.10] - 2026-12-12

### Added

- `upload()` takes the file's name as an optional third argument: `upload(file, 'png', 'launch.png')`. PostQueen keeps it as the file's name in the media library, where search finds it. Only the last part of a path is sent. Without a name the file is sent as `upload.<extension>`, as before.
- `integrations()` takes an optional `{ group }` and then lists only that customer's channels, as `GET /public/v1/integrations?group=` does. The type is exported as `IntegrationListInput`.

### Fixed

- A picture in `post()` can carry `alt`, `thumbnail` and `thumbnailTimestamp`. The API takes them, but the type allowed only `id` and `path`, so `{ path, alt }` did not compile.
- A base URL that ends in `/`, passed to the constructor or set in `POSTQUEEN_API_URL`, sent every request to `//public/v1/...`. The trailing slashes are removed once, when the client is created.
- `deletePost()` encodes the id it puts in the URL. It still returns the raw `Response`.

## [1.0.9] - 2026-12-10

1.0.9 was not published on 2026-12-08 (npm's latest is 1.0.8), so this release carries those changes and the fixes after them.

### Fixed

- `post()` fills in each picture's `id` when it is left out, as the CLI does. The API refuses a picture without one, and the types already let you leave it out.
- `postList()` takes `PostListInput`, where `customer` is optional, as it is to the API. Typed as the server's `GetPostsDto`, a call without it did not compile.
- The README's quick start compiles with `strict` on: it runs inside an async function and says what it expects from the JSON `integrations()` and `upload()` return.
- The README's quick start schedules its post for a date to come. Its date had passed, and a post scheduled in the past goes out at once.

### Changed

- `package.json` declares `"engines": { "node": "^20.19.0 || >=22.12.0" }`. `node-fetch` 3 is an ES module and the SDK is CommonJS, so it needs a Node.js that can `require()` one; those versions also have the global `Blob` that `upload()` uses.
- The README names the menu entry as the app shows it: Connections > API key. It said API Keys, which is the Settings tab's name.
- The npm page drops the NEW pills on Grok Bot and Muse.
- The homepage is the SDK guide, https://docs.postqueen.ai/public-api/sdk, and the keywords describe the package: `sdk`, `api-client`, `typescript`, `social-media-api`, `social-media-scheduler` and the rest.
- The package ships this changelog.

## [1.0.8] - 2026-10-28

### Changed

- The types follow the 30 networks the API has. 1.0.7 still declared the settings of a network the API no longer has.

## [1.0.7] - 2026-09-25

### Changed

- The npm page lists the AI agents in the homepage's order. No code changes.

## [1.0.6] - 2026-09-23

### Changed

- The npm page matches the GitHub README: the Node SDK banner, colour badges, the AI agents and networks card and the PostQueen Cloud trial. No code changes.

## [1.0.5] - 2026-09-23

### Fixed

- `post()` takes `CreatePostInput`, which leaves out the fields the API fills in itself, and fills in `shortLink`, `tags` and each part's `image` when they are missing. It took the server's `CreatePostDto`, so the README's own example did not compile.
- `upload()` sends a video with its own content type (mp4, mov), and webp too. It sent every file as `image/jpeg`.
