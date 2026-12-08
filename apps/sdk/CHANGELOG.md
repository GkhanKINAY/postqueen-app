# Changelog

All notable changes to `@postqueen/node` are listed here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.0.9] - 2026-12-08

### Changed

- The README names the menu entry as the app shows it: Connections > API key. It said API Keys, which is the Settings tab's name.
- The npm page drops the NEW pills on Grok Bot and Muse.
- `package.json` declares `"engines": { "node": ">=18" }`, the first Node.js release with a global `Blob`, which `upload()` uses. The homepage is the SDK guide, https://docs.postqueen.ai/public-api/sdk, and the keywords describe the package: `sdk`, `api-client`, `typescript`, `social-media-api`, `social-media-scheduler` and the rest.
- The package ships this changelog. No code changes.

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
