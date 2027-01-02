---
name: ofm-standalone
description: Run Our Free Model as a standalone local HTTP service without dsh. Use when the user wants npm run start:standalone, OFM_HOME, LAN relay, or packages/standalone.
---

# Standalone local service

The standalone product runs without DSH, Cordis, profiles, or host credential
stores. It must be started from the **full repository root** (not from a copy of
`packages/standalone` alone; standalone install artifacts are not published yet).

Entry: `npm run start:standalone` → `node packages/standalone/cli.mjs`.

## Start

```sh
npm run start:standalone
npm run start:standalone -- --port 18900 --data-dir /path/to/ofm-data
```

Flags (from `packages/standalone/cli.mjs`):

| Flag | Behaviour |
| :--- | :--- |
| `--port <n>` | Listen port; default `18900`. `0` lets the OS assign. Busy ports fall through to the shared auto-pick logic. |
| `--data-dir <path>` | Data directory; else `OFM_HOME`, else `~/.our-free-model`. |
| `--no-refresh` | Skip boot and periodic core refresh; manual refresh and inference still work. |
| `--probe` | Retained for compatibility only — CLI help states auto-probe sends no requests. Boot refresh always calls `refreshCatalog({ probe: false })`. Use the management UI probe action for an explicit probe. |
| `--lan` / `--no-lan` | Enable or disable the LAN inference relay and persist the setting. |
| `--lan-port <n>` | Save the desired LAN port (default `0`); does **not** enable the relay by itself. |
| `--help` | Print usage. |

Startup prints a one-time management URL (valid ~10 minutes, single redemption),
the API base, and the path of the key file — not the API key itself. Open the
management link in a browser.

## Data and auth

- Does **not** read `DSH_HOME` or import plugin credentials.
- Plugin data stays under `DSH_HOME/our-free-model` or `~/.dsh/our-free-model`;
  do not point `OFM_HOME` at the plugin data directory.
- API key lives in that data dir's `settings.json` as `forwardKey`.
- `GET /health` is unauthenticated product status; inference and model list need
  `Authorization: Bearer <API Key>`.
- One service instance per data directory (`service.lock`).

## LAN relay

```sh
npm run start:standalone -- --lan --lan-port 18901
```

Relay binds `0.0.0.0` and forwards only model-list plus Chat Completions,
Responses, Messages, and Messages `count_tokens` (with or without `/v1`).
Management stays on loopback. LAN clients use `standaloneLanKey`, never the
local `forwardKey`. Docs: `packages/standalone/README.md`,
`docs/standalone-quickstart-zh.md`.
