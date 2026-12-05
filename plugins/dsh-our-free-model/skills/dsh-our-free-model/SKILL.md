---
name: dsh-our-free-model
description: Install and use Our Free Model (dsh-our-free-model), the zero-dependency DeepSeek Harness plugin for free frontier models plus account/aggregate lanes and a local gateway. Use when the user mentions OFM, dsh-our-free-model, free-lane models in dsh, @ebony-vinyl/dsh-our-free-model, or installing this plugin into a dsh profile.
---

# Our Free Model

dsh-our-free-model is a model-provider plugin for DeepSeek Harness (dsh). It
mounts without a build step and with zero runtime dependencies. After install,
the model picker gains free-lane models (no account or API key), optional
account channels, aggregate `provider/model` rows from your own keys, named
`combo:` fallback chains, and a local OpenAI-compatible gateway that also speaks
Anthropic Messages.

Canonical repo: `https://github.com/Ebony-Vinyl/dsh-our-free-model`. Node
`^22.19.0 || >=24.0.0`. Read root `AGENTS.md` before changing product scope;
it outranks `CONTRIBUTING.md`.

## Install into dsh

Prefer the plugin manager, or from a trusted checkout:

```sh
dsh plugin --profile web add /absolute/path/dsh-our-free-model
```

Restart once. Pass the profile you actually use. Electron desktop profiles are
owned by the desktop app — use its plugin manager, not the CLI.

Scoped npm package published by this project:

```sh
dsh plugin --profile web add @ebony-vinyl/dsh-our-free-model
```

**Never install the bare npm name `dsh-our-free-model`.** That registry package
is third-party and does not match this repository (`index.js` / `client.js`
differ; it adds `src/channel-visibility.js`). You lose signed-manifest checks
and in-app upgrades.

When the host blocks `link:` / junctions, pack a local tarball into
`<DSH_HOME>/profiles/<profile>/vendor/`, depend on
`file:./vendor/dsh-our-free-model-<version>.tgz` (version from root
`package.json`), and append `dsh-our-free-model` to `dsh.profile.bundles`.
Details: `docs/install.md`.

## What the plugin provides

| Lane | Needs |
| :--- | :--- |
| Free lane (OpenCode keyless) | Nothing |
| Kilo free pool | Nothing (prompts may be logged upstream — no secrets) |
| EAC | GitHub login + star on this repo (compatible hosts) |
| Ten account channels | Platform accounts (LobsterAI, Qoder, Qoder CN, TRAE, Cline, Loomy, Raccoon, MiniMax Code, ZCode, Gemini) |
| Aggregate (77 providers) | Your own keys where required |
| `combo:<name>` chains | Models from any of the above |

Settings live under **Settings → Our Free Model** (thirteen pages). Plugin data
defaults to `DSH_HOME/our-free-model/` (or `~/.dsh/our-free-model`). The local
forward listener binds loopback only (`127.0.0.1:18899` by default) and rejects
requests without a key. Feature detail: `docs/features.md`. Network boundaries:
`docs/privacy-and-network.md`.

## When the user wants the service without dsh

From the full repository root (not a copy of `packages/standalone` alone):

```sh
npm run start:standalone
```

See the `ofm-standalone` skill. For contributor checks and what not to touch,
see `ofm-contribute`.
