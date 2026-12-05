# chat-demo（Worker 托管改造版）

English | [简体中文](README.zh-CN.md)

This is the frontend from [`deepseek-ai/chat-demo`](https://github.com/deepseek-ai/chat-demo), adapted to run behind a single Cloudflare Worker that hosts the provider keys. The browser talks only to the same-origin Worker (relative `/anthropic`, `/v1/tools`, `/api` paths) and never sees a DeepSeek key.

## What changed from upstream

- **No browser-held key.** The API key setting was replaced by a **model selector** backed by `GET /api/models`; requests go to relative paths served by the Worker.
- **Site capabilities.** `src/services/site.ts` loads `/api/meta` and `/api/models`; voice and search availability come from the server contract.
- **Cloud sync (opt-in)** and **share links** added to the UI (`src/services/chat/sync.ts`, `src/services/chat/share.ts`).
- **Optional access password** for deployments that set `ACCESS_PASSWORD`.

## Getting started

Install Node.js 22+ and pnpm, then from the repo root:

```sh
pnpm --dir app install
pnpm --dir app dev     # frontend on :8090, API proxied to wrangler dev on :8787
```

In another terminal run the Worker:

```sh
npx wrangler dev --port 8787
```

Open http://localhost:8090. Configure a provider once at `/admin`.

## Development

| Command       | Description                  |
| ------------- | ---------------------------- |
| `pnpm dev`    | Start the development server |
| `pnpm build`  | Build into `dist/`           |
| `pnpm type`   | Run TypeScript type checks   |
| `pnpm lint`   | Lint with oxlint             |
| `pnpm format` | Format with oxfmt            |

`rspack.config.ts` uses an empty API origin so everything stays same-origin, and proxies API paths to `wrangler dev` during development. The build copies `public/` (admin console and share page) into `dist/`.

Chat uses the selected model through Anthropic-compatible Messages / Files APIs served by the Worker. Speech features use ASR / TTS endpoints backed by DeepSeek. Attachments are parsed by the Worker, so the frontend keeps its Files API calls unchanged.

## License

[MIT](LICENSE). The build copies the license to `dist/LICENSE`; include it when distributing the app.
