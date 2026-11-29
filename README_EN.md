<div align="center">
  <img src="icon.svg" alt="Our Free Model — free model provider plugin for DeepSeek Harness" width="120">

# dsh-our-free-model

[简体中文](README.md) | **English**

  <img alt="license" src="https://img.shields.io/badge/license-MIT-263146?style=flat-square">
  <img alt="zero dependencies" src="https://img.shields.io/badge/dependencies-zero-4b6fff?style=flat-square">
  <img alt="build step" src="https://img.shields.io/badge/build%20step-none-7da1de?style=flat-square">
  <img alt="dsh kernels" src="https://img.shields.io/badge/dsh-0.1.5--0.2.2--rc.5-2f6f4f?style=flat-square">
  <img alt="status" src="https://img.shields.io/badge/status-beta-f0a441?style=flat-square">
  <br>
  <a href="https://trendshift.io/repositories/261203"><img alt="GITHUB TRENDING #1, Repository Of The Day" src="docs/images/trendshift-daily-laurel-gold.svg" width="250" height="55"></a>
  <a href="https://trendshift.io/weekly?language=JavaScript"><img alt="Trendshift JavaScript Weekly #1 (October 5-11, 2026; ranking in progress)" src="docs/images/trendshift-weekly-2026-10-11-first-gold.svg" width="250" height="55"></a>
  <br>
  <sub>Trendshift JavaScript Weekly #1 · October 5-11, 2026 · Ranking in progress, as of October 11, 2026</sub>

</div>

<div align="center">

> Install the plugin in dsh to use the free lane without signing in, creating an
> account, or entering an API key.
>
> 在 dsh 里装上插件即可使用免费车道，无需登录、注册或填写 API Key。
>
> The roster follows upstream, availability is measured from **your own** network
> egress, the thinking-effort control sends a real budget instead of a prompt hint, and
> a local OpenAI-compatible forward port comes included.
>
> It mounts as a pure plugin: no core changes, no build step, zero dependencies.

</div>

---

## Contents

| Getting started | Features | Development and community |
| :--- | :--- | :--- |
| [Download](#download)<br />[What this is](#what-this-is)<br />[Core capabilities](#core-capabilities)<br />[Quick start](#quick-start)<br />[Where the models come from](#where-the-models-come-from) | [Interface](#interface)<br />[Feature guide](docs/features.md)<br />[Known limitations](#known-limitations)<br />[Network and privacy](#network-and-privacy) | [Development and contributing](#development-and-contributing)<br />[Contributors](#contributors)<br />[Documentation index](docs/README.md)<br />[License](#license)<br />[Thanks](#thanks)<br />[Star history](#star-history) |

## Download

<div align="center">

### ⬇️ [**Windows desktop + plugin package**](https://github.com/Ebony-Vinyl/dsh-our-free-model/releases/latest)

**The latest release of both the plugin and the desktop app, checksums included**

<a href="https://github.com/Ebony-Vinyl/dsh-our-free-model/releases/latest"><img alt="latest release" src="https://img.shields.io/github/v/release/Ebony-Vinyl/dsh-our-free-model?sort=semver&label=release&color=2f6f4f&style=for-the-badge"></a> <a href="https://github.com/Ebony-Vinyl/dsh-our-free-model/releases/latest"><img alt="Windows desktop" src="https://img.shields.io/github/v/release/Ebony-Vinyl/dsh-our-free-model?sort=semver&label=windows&color=4b6fff&style=for-the-badge"></a> <a href="https://www.npmjs.com/package/@ebony-vinyl/dsh-our-free-model"><img alt="npm" src="https://img.shields.io/npm/v/@ebony-vinyl/dsh-our-free-model?label=npm&color=cb3837&style=for-the-badge"></a>

| Artifact | What it is | Download |
| :--- | :--- | :--- |
| **Windows desktop** | `Our.Free.Model_<version>_x64-setup.exe`, bundled runtime, install and run | [Download](https://github.com/Ebony-Vinyl/dsh-our-free-model/releases/latest) |
| **Plugin package** | `dsh-our-free-model-<version>.tgz`, for an existing dsh install | [Download](https://github.com/Ebony-Vinyl/dsh-our-free-model/releases/latest) |
| **macOS community build** | `Our.Free.Model_<version>_aarch64.dmg`, Apple Silicon, unsigned | [View](https://github.com/Ebony-Vinyl/dsh-our-free-model/releases?q=-macos-unofficial) |

</div>

> Version numbers come from shields.io reading the latest Release, so **this section needs no edit after a release**. The macOS build ships as a separate `-macos-unofficial` Release and needs Gatekeeper approval on first launch; see the [install notes](docs/install.md#桌面安装包macos社区构建).

## What this is

dsh-our-free-model is a model provider plugin for DeepSeek Harness (dsh). Once installed, the model picker gains several groups of models, and the free lane among them needs no account, no key and no backend quota.

The plugin mounts as a pure plugin: no core changes, no build step, zero runtime dependencies. The roster is re-fetched from upstream on every refresh, availability is measured from this machine's own network egress, and no static snapshot is kept inside the plugin.

Beyond the free lane, the same picker can also carry models from your own accounts, models behind your own API keys, and named fallback chains that string them together. All thirteen settings pages, the local gateway and the usage dashboard live inside the plugin; no separate service is needed.

## Core capabilities

| What you want to do | How OFM does it |
| :--- | :--- |
| Talk to a model without a key | The free lane talks to the OpenCode keyless gateway directly; the Kilo free pool goes through Kilo's public gateway. Neither needs an account |
| Use quota you already have | Ten account channels work out of the box: LobsterAI, Qoder, Qoder China, TRAE, Cline, Loomy, Raccoon, MiniMax Code, ZCode, Gemini |
| Use a key you already bought | The aggregate lane ships a registry of 77 providers; a key makes its models appear as `provider/model` in the same list |
| Control how much thinking costs | Models with an effort menu get their own level sent as `reasoning_effort`; the rest use a budget ladder that sends a real token ceiling |
| Reuse the models from other tools | The local gateway speaks Chat Completions, Responses and Anthropic Messages |
| Spend fewer tokens on tool output | `tool_result` is rewritten in place before the request leaves; a 40 KB `git diff` can shed about nine tenths of its bytes |
| Fall back automatically | Several models become one `combo:<name>` chain; failures before any content switch silently to the next link |
| See what you used | A local dashboard: token heatmap, total curves, output speed and first-token latency |
| Install community plugins | The plugin centre manages channel, enhancement and page plugins behind a signed index and a Worker sandbox |
| Upgrade without reinstalling | One click in settings: download, verify, back up, replace, hot reload. Any failure rolls back |

## Quick start

### Install into dsh (recommended)

Add this repository through dsh's plugin manager, or use the command line:

```
dsh plugin --profile web add /absolute/path/dsh-our-free-model
```

Restart the app once afterwards, and pass the profile name you actually use. A desktop (Electron) profile is managed exclusively by the desktop application; use its own plugin manager in that case.

### Install from npm

This repository publishes the scoped package `@ebony-vinyl/dsh-our-free-model`:

```
dsh plugin --profile web add @ebony-vinyl/dsh-our-free-model
```

Without a version specifier this installs the latest published version.

The bare name `dsh-our-free-model` on npm is packaged by a third party and does not match this repository: its `index.js` and `client.js` are modified, and it carries a `src/channel-visibility.js` this repository never had. Installing it gets you neither the signed manifest check nor in-app upgrades.

### Install by hand (local tarball)

When the host restricts `link:` dependencies or junctions, install a tarball built from audited source into the profile: put the package in `<DSH_HOME>/profiles/<profile>/vendor/`, point the profile's `package.json` dependencies at it, and append `dsh-our-free-model` to `dsh.profile.bundles`.

```json
"dsh-our-free-model": "file:./vendor/dsh-our-free-model-2.9.2.tgz"
```

The filename version follows this repository's `package.json`; do not substitute a same-named npm registry version. Full steps and caveats are in the [install notes](docs/install.md#手工安装本地-tarball).

### Desktop installers

Windows builds ship with each Release. The macOS build is a community build without Apple signing or notarisation, so Gatekeeper blocks the first launch. See [install notes](docs/install.md#桌面安装包macos社区构建) for how to allow it.

### Standalone local service

Runs without dsh. From the root of the full repository:

```
npm run start:standalone
```

It defaults to `~/.our-free-model` and port 18900, has its own API key, and never reads plugin data. Open the one-time management link printed in the terminal; see the [standalone service notes](packages/standalone/README.md).

### When installation fails

`PROFILE_UPGRADE_REQUIRED`, `ERR_PNPM_VIRTUAL_STORE_DIR_MAX_LENGTH_DIFF`, a failing `git ls-remote`, or a profile owned by Electron: causes and fixes are in the [install notes](docs/install.md).

## Where the models come from

| Lane | Upstream | What it needs |
| :--- | :--- | :--- |
| Free lane | The OpenCode keyless gateway | Nothing |
| Kilo free pool | Kilo AI's public gateway | Nothing |
| EAC | A gateway the project maintainers run | A GitHub login and a star on this repository |
| Ten account channels | Each channel's own official endpoints | An account on that platform |
| Aggregate lane | The official endpoints of 77 providers | Your own API key |
| Fallback chains | Any combination of the lanes above | Nothing extra |

Free quota is granted unilaterally by upstream and can be rate-limited, priced or withdrawn. Kilo's free pool states on its model cards that prompts may be logged by the upstream provider and used to improve their services, so do not send sensitive content. The full destination list, triggers and local credential discovery paths are in [network and privacy boundaries](docs/privacy-and-network.md).

## Interface

Settings → Our Free Model, thirteen pages:

| Page | Purpose |
| :--- | :--- |
| Free models | Free-lane roster; the tank level is the share of reachable models |
| Routing | Fallback chain editor |
| Token savers | Compaction switches, two prompt families, five local answers, savings stats |
| EAC models | EAC authorisation and models; the level is pool load |
| EAC router | Ten channel cards: login, accounts, model switches, one-click credit claims |
| Aggregate | Provider registry, keys, tests, model discovery, base URL overrides |
| Model workspace (magpie) | Subscription accounts and the local model workbench |
| OFM channel extensions | Channel plugin management |
| Gateway | Gateway switch and key, LAN relay, connect recipes |
| Picks | Three cards: EAC-Desktop, EAC-Pack, EAC-design-world |
| Dashboard | Today and lifetime tokens, average speed, cache hit rate, success rate |
| Request log | Per-request detail: outcome, duration, first token, speed, token split |
| Plugin upgrade | Version check, one-click upgrade and hot reload |

Page switches and card entrances are 150–250 ms transitions, disabled entirely under `prefers-reduced-motion`. Every page links back to the repository for a star. The visual-effects switch at the top defaults to off; the tank and all business features are unaffected.

## Feature guide

Full descriptions, measured numbers and known limits for every lane are in the [feature guide](docs/features.md). The detailed guides are written in Chinese for now; this README and the archive of past verification rounds below are in English.

- [Free lane](docs/features.md#免费车道)
- [Account channels and EAC](docs/features.md#账号渠道与-eac)
- [Aggregate lane](docs/features.md#聚合渠道)
- [Token savers](docs/features.md#省-token)
- [Routing](docs/features.md#路由)
- [Local gateway](docs/features.md#本地网关)
- [Plugin centre](docs/features.md#插件中心)
- [Announcements and upgrades](docs/features.md#公告与升级)
- [Dashboard and interface](docs/features.md#看板与界面)

Past verification rounds, moved out of this README as of v2.9.1, are archived in [verification history](docs/verification-history-en.md).

## Known limitations

The measured basis for each of these is in the [feature guide](docs/features.md#已知边界).

- **"Unlimited" does not mean unrated.** The free lane has no quota system, but it meters by session and returns 429 when you saturate it in a short window. The plugin marks that model as rate-limited and the next probe restores it.
- **Thinking and the answer share one output budget.** Some models stay silent for 60–70 seconds while reasoning and send no reasoning frames at all; such turns end with `stop` and an empty body. Raise the per-call output ceiling above 16K, or use a model whose card says `reasoning: false`.
- **The speed column may read —.** A model whose answer lands in one or two large frames, or whose reasoning is not streamed, has no measurable window. The dashboard leaves it blank rather than counting thinking time as output speed.
- **Upstream sessions are isolated per conversation.** A turn without a session id joins one reserved global session and shares upstream state with other id-less turns. Use the session-id call shape when running several sensitive conversations in parallel.
- **Automatic recovery is bounded.** Only a pure-reasoning EOF and a pure-reasoning empty stop are recovered, at most one extra request. Delivered content, tool calls, user cancellation and explicit errors never trigger it.
- **The source is plain JavaScript.** A local plugin has to be. Anyone who can read that directory can read the gateway logic; obfuscation does not solve it.
- **The upgrade trust root is an Ed25519 public key pinned in the plugin.** A manifest must carry the release signature to install, so a poisoned mirror only makes the upgrade fail. Whoever holds the release key can push arbitrary code, which is equivalent to "can push to the repository" in this trust model.
- **Authorisation level depends on the composition.** With a connection service mounted it matches the kernel's `/api`; a minimal composition falls back to a structural fence, and other local processes can still reach it.

## Network and privacy

The plugin's own usage, settings and forward keys live in `DSH_HOME/our-free-model/`. Request parameters and credentials a feature needs are sent to the corresponding service.

The local forward listener binds to loopback only, `127.0.0.1:18899` by default, and rejects requests without a key. Rebinding it to a routable address is refused. Cross-machine use requires explicitly enabling the LAN relay, which binds a routable address, requires a separate LAN key on every request, and carries only five model API paths.

Announcement and update manifests, the plugin market index, egress IP probes, account-channel login and inference, and aggregate provider requests each have their own trigger. The full boundary is in [network and privacy boundaries](docs/privacy-and-network.md).

## Disclaimer

- **This plugin is a client, not a model service.** Every model response is produced and transmitted by the third-party upstreams above (the OpenCode keyless gateway, Kilo AI's public gateway, and any EAC gateway you deploy). The plugin does not host, modify or filter model output, and models can produce wrong, outdated or biased content.
- **Free does not mean unlimited, and does not mean private.** Free quota is granted unilaterally by upstream and can be rate-limited, priced or withdrawn at any time. Kilo's free pool states that prompts may be logged by the upstream provider and used to improve their services. **Do not send passwords, keys, personal identifiers, trade secrets or anything you would not hand to a third party** through the free lane; use your own paid API for production and sensitive work.
- **Upstream terms are yours to follow.** Using a channel means you accept that upstream's terms of service and usage policy. Rate limits, bans or other consequences of violating them are the user's responsibility.
- **The EAC channel is for GitHub-authorised users only.** The gateway is run by the project maintainers and unlocks with a GitHub login plus a star on this repository, at no cost.
- **This plugin is not affiliated with or endorsed by any upstream vendor.** Vendor names and trademarks belong to their owners and are referenced only to describe provenance.

## Development and contributing

Node `^22.19.0 || >=24.0.0` is required. There is no install step and no dependency.

```
npm run test:contributor   # offline suites and structure checks; no network, no free quota
npm run typecheck          # adapter seam only
git diff --check
```

Release manifests and catalog records are signed by maintainers; contributors neither need nor should hold the release key. See [CONTRIBUTING.md](CONTRIBUTING.md) for the full flow and [contributor checks and release signing](docs/contributor-ci-signing.md) for how the CI checks divide up.

A live self-test goes to the network and spends free quota, so it stays a deliberate act outside `npm test`:

```
node scripts/host-selftest.mjs
```

## License

This repository's own code is MIT; see [LICENSE](LICENSE). Third-party components keep their own terms: the full GPL-3.0 and AGPL-3.0-only texts ship in the root `LICENSE` that goes out with npm and Releases, the Apache-2.0 text ships with `vendor/magpie/NOTICE.md`, and the source repository's `LICENSES/` keeps the standalone texts and provenance records.

This project is an independent plugin with no affiliation, endorsement or sponsorship from any model provider.

## Thanks

Thanks to [Jet (iJetLi)](https://gitee.com/iJetLi) for the channel pack
(`vendor/channel-pack/`, MIT) — the login flows, account pools and local gateway
for all ten built-in account channels come from it; its LICENSE and NOTICE.md
sit in that directory.

Thanks also to:

- [models.dev](https://github.com/anomalyco/models.dev) (MIT) — model windows, output ceilings and thinking tiers. The catalogue data is used under MIT; the full text is in [LICENSE](LICENSE).
- [9router](https://github.com/decolua/9router) (MIT) — origin of the eight evidence scripts under `scripts/probes/`. Those eight files are byte-for-byte copies with only the probe base URL changed; each carries its MIT attribution in the file header and the full licence is in [LICENSE](LICENSE). They import 9router's own modules, so they run only inside that project's checkout, and they are not part of the release set.
- [magpie-muse-web](https://github.com/JohnWangggg/magpie-muse-web) (no SPDX licence declared upstream) — upstream of the `muse-web` bridge extension.

**The following projects are historical implementation sources or compatibility references.** Replacement records do not by themselves erase provenance or settle licence obligations:

- [opencode2api](https://github.com/jasonxu114514/opencode2api) (GPL-3.0) — historical free-lane request-shaping source. The [maintenance notes](src/o2a/SYNC.md) and [asset provenance](docs/opencode-assets.md) record the current replacement status and assets generated from [sst/opencode](https://github.com/sst/opencode) (MIT). The maintainers read the earlier source and make no clean-room claim.
- [free-claude-code](https://github.com/Alishahryar1/free-claude-code) (AGPL-3.0-only) — historical provider-directory and local-answer source. Persisted keys and manual compatibility records retain their source history; the entire directory cannot be described as rebuilt from current official sources. See [provider compatibility](docs/provider-compatibility.md) and the [replacement record](docs/verification/2026-11-18-independent-core.md).
- [trae-mate](https://github.com/luckymiaow/trae-mate) (MIT) — an early reference for the TRAE check-in flow, since rewritten.
- [dsh-cline-pass](https://github.com/codeOct/dsh-cline-pass) (MIT) — an early reference for Cline quota and request logging, since rewritten.
- [rtk](https://github.com/rtk-ai/rtk) (CLI Apache-2.0, engine BUSL-1.1) — the earliest reference for the tool-output filters. `src/token-saver/compact/` has been rewritten in full; only RTK's output markers and thresholds remain, because those markers are a wire format a model has been trained to read — changing them would change model behaviour rather than make the code more original. The replacement scope is in the [2.8.6 verification notes](docs/verification/2026-11-18-independent-core.md).

The root MIT licence covers only the code OFM wrote. The components and data still in use are provided under their own licences, whose full terms govern. This list is a provenance record and does not change any component's licence.

## Community and support

<div align="center">
  <img src="docs/images/qq-group-1049452906.jpg" alt="QR code for OFM技术交流[19] (QQ group: 1049452906)" width="300">
  <br>
  <b>QQ group: 1049452906 (OFM技术交流[19])</b>
  <br>
  Scan the QR code to join, discuss the plugin, report issues and share tips.
</div>

Check the [install notes](docs/install.md) and [known limitations](#known-limitations) before opening an issue. For security reports, do not open a public issue; follow [CONTRIBUTING.md](CONTRIBUTING.md#安全问题) and contact the maintainers privately.

## Contributors

<!-- contributors:begin -->
<div align="center">

<p align="center"><a href="https://github.com/Ebony-Vinyl" title="Ebony-Vinyl · 322 commits"><img src="https://avatars.githubusercontent.com/u/245557608?v=4" width="48" height="48" alt="Ebony-Vinyl"></a>&nbsp; <a href="https://github.com/zixin947" title="zixin947 · 426 commits"><img src="https://avatars.githubusercontent.com/u/318131693?v=4" width="48" height="48" alt="zixin947"></a>&nbsp; <a href="https://github.com/look-back-lysj" title="look-back-lysj · 65 commits"><img src="https://avatars.githubusercontent.com/u/318155171?v=4" width="48" height="48" alt="look-back-lysj"></a>&nbsp; <a href="https://github.com/menghuanshiguang" title="menghuanshiguang · 27 commits"><img src="https://avatars.githubusercontent.com/u/60821280?v=4" width="48" height="48" alt="menghuanshiguang"></a>&nbsp; <a href="https://github.com/poboll" title="poboll · 19 commits"><img src="https://avatars.githubusercontent.com/u/80184334?v=4" width="48" height="48" alt="poboll"></a>&nbsp; <a href="https://github.com/licy18" title="licy18 · 4 commits"><img src="https://avatars.githubusercontent.com/u/37565363?v=4" width="48" height="48" alt="licy18"></a>&nbsp; <a href="https://github.com/eacheat53" title="eacheat53 · 3 commits"><img src="https://avatars.githubusercontent.com/u/123884056?v=4" width="48" height="48" alt="eacheat53"></a>&nbsp; <a href="https://github.com/lylx1997" title="lylx1997 · 3 commits"><img src="https://avatars.githubusercontent.com/u/134780152?v=4" width="48" height="48" alt="lylx1997"></a>&nbsp; <a href="https://github.com/atattier" title="atattier · 2 commits"><img src="https://avatars.githubusercontent.com/u/323106907?v=4" width="48" height="48" alt="atattier"></a>&nbsp; <a href="https://github.com/BAIKAI23333" title="BAIKAI23333 · 2 commits"><img src="https://avatars.githubusercontent.com/u/196413461?v=4" width="48" height="48" alt="BAIKAI23333"></a><br><a href="https://github.com/dtyg123" title="dtyg123 · 2 commits"><img src="https://avatars.githubusercontent.com/u/171705219?v=4" width="48" height="48" alt="dtyg123"></a>&nbsp; <a href="https://github.com/jeo-ch" title="jeo-ch · 2 commits"><img src="https://avatars.githubusercontent.com/u/64566865?v=4" width="48" height="48" alt="jeo-ch"></a>&nbsp; <a href="https://github.com/knight-de-ficus" title="knight-de-ficus · 2 commits"><img src="https://avatars.githubusercontent.com/u/97825853?v=4" width="48" height="48" alt="knight-de-ficus"></a>&nbsp; <a href="https://github.com/Laiji-JH" title="Laiji-JH · 2 commits"><img src="https://avatars.githubusercontent.com/u/347379838?v=4" width="48" height="48" alt="Laiji-JH"></a>&nbsp; <a href="https://github.com/lanyun077" title="lanyun077 · 2 commits"><img src="https://avatars.githubusercontent.com/u/186024291?v=4" width="48" height="48" alt="lanyun077"></a>&nbsp; <a href="https://github.com/lifelover26" title="lifelover26 · 2 commits"><img src="https://avatars.githubusercontent.com/u/289376850?v=4" width="48" height="48" alt="lifelover26"></a>&nbsp; <a href="https://github.com/miztizm" title="miztizm · 2 commits"><img src="https://avatars.githubusercontent.com/u/617020?v=4" width="48" height="48" alt="miztizm"></a>&nbsp; <a href="https://github.com/Nyarlathoteppppp" title="Nyarlathoteppppp · 2 commits"><img src="https://avatars.githubusercontent.com/u/126082256?v=4" width="48" height="48" alt="Nyarlathoteppppp"></a>&nbsp; <a href="https://github.com/oiupoyt" title="oiupoyt · 2 commits"><img src="https://avatars.githubusercontent.com/u/212354323?v=4" width="48" height="48" alt="oiupoyt"></a>&nbsp; <a href="https://github.com/OMSociety" title="OMSociety · 2 commits"><img src="https://avatars.githubusercontent.com/u/85862362?v=4" width="48" height="48" alt="OMSociety"></a><br><a href="https://github.com/popofthedead" title="popofthedead · 2 commits"><img src="https://avatars.githubusercontent.com/u/53474017?v=4" width="48" height="48" alt="popofthedead"></a>&nbsp; <a href="https://github.com/rahul05ranjan" title="rahul05ranjan · 2 commits"><img src="https://avatars.githubusercontent.com/u/11793455?v=4" width="48" height="48" alt="rahul05ranjan"></a>&nbsp; <a href="https://github.com/spearzificial" title="spearzificial · 2 commits"><img src="https://avatars.githubusercontent.com/u/342299391?v=4" width="48" height="48" alt="spearzificial"></a>&nbsp; <a href="https://github.com/suantea" title="suantea · 2 commits"><img src="https://avatars.githubusercontent.com/u/108558399?v=4" width="48" height="48" alt="suantea"></a>&nbsp; <a href="https://github.com/xrkseek" title="xrkseek · 2 commits"><img src="https://avatars.githubusercontent.com/u/141429406?v=4" width="48" height="48" alt="xrkseek"></a>&nbsp; <a href="https://github.com/5nahCIvoLaF" title="5nahCIvoLaF · 1 commits"><img src="https://avatars.githubusercontent.com/u/113656575?v=4" width="48" height="48" alt="5nahCIvoLaF"></a>&nbsp; <a href="https://github.com/AkumaYUC" title="AkumaYUC · 1 commits"><img src="https://avatars.githubusercontent.com/u/109244469?v=4" width="48" height="48" alt="AkumaYUC"></a>&nbsp; <a href="https://github.com/AxelBeary" title="AxelBeary · 1 commits"><img src="https://avatars.githubusercontent.com/u/140876946?v=4" width="48" height="48" alt="AxelBeary"></a>&nbsp; <a href="https://github.com/caimanblackbyte" title="caimanblackbyte · 1 commits"><img src="https://avatars.githubusercontent.com/u/312278548?v=4" width="48" height="48" alt="caimanblackbyte"></a>&nbsp; <a href="https://github.com/CaiYan12" title="CaiYan12 · 1 commits"><img src="https://avatars.githubusercontent.com/u/43238058?v=4" width="48" height="48" alt="CaiYan12"></a><br><a href="https://github.com/colorgarden" title="colorgarden · 1 commits"><img src="https://avatars.githubusercontent.com/u/195568571?v=4" width="48" height="48" alt="colorgarden"></a>&nbsp; <a href="https://github.com/EIGHTfs" title="EIGHTfs · 1 commits"><img src="https://avatars.githubusercontent.com/u/38984640?v=4" width="48" height="48" alt="EIGHTfs"></a>&nbsp; <a href="https://github.com/Git09527" title="Git09527 · 1 commits"><img src="https://avatars.githubusercontent.com/u/71007630?v=4" width="48" height="48" alt="Git09527"></a>&nbsp; <a href="https://github.com/lfu45757-star" title="lfu45757-star · 1 commits"><img src="https://avatars.githubusercontent.com/u/238837725?v=4" width="48" height="48" alt="lfu45757-star"></a>&nbsp; <a href="https://github.com/liuyihengq" title="liuyihengq · 1 commits"><img src="https://avatars.githubusercontent.com/u/91345552?v=4" width="48" height="48" alt="liuyihengq"></a>&nbsp; <a href="https://github.com/maxiaochao-574" title="maxiaochao-574 · 1 commits"><img src="https://avatars.githubusercontent.com/u/176139640?v=4" width="48" height="48" alt="maxiaochao-574"></a>&nbsp; <a href="https://github.com/mengzi0771" title="mengzi0771 · 1 commits"><img src="https://avatars.githubusercontent.com/u/234960760?v=4" width="48" height="48" alt="mengzi0771"></a>&nbsp; <a href="https://github.com/mht2953658596" title="mht2953658596 · 1 commits"><img src="https://avatars.githubusercontent.com/u/59814105?v=4" width="48" height="48" alt="mht2953658596"></a>&nbsp; <a href="https://github.com/secwork-hub" title="secwork-hub · 1 commits"><img src="https://avatars.githubusercontent.com/u/321304748?v=4" width="48" height="48" alt="secwork-hub"></a>&nbsp; <a href="https://github.com/shark-QAQ" title="shark-QAQ · 1 commits"><img src="https://avatars.githubusercontent.com/u/152892001?v=4" width="48" height="48" alt="shark-QAQ"></a><br><a href="https://github.com/XiaoBinGan" title="XiaoBinGan · 1 commits"><img src="https://avatars.githubusercontent.com/u/35291372?v=4" width="48" height="48" alt="XiaoBinGan"></a>&nbsp; <a href="https://github.com/zhangkom" title="zhangkom · 1 commits"><img src="https://avatars.githubusercontent.com/u/15842542?v=4" width="48" height="48" alt="zhangkom"></a></p>

<sub>42 contributors · <a href="https://github.com/Ebony-Vinyl/dsh-our-free-model/graphs/contributors">see the full list</a></sub>

**Every commit makes the whole picture more complete.**

A channel adapter, a fixed error message, a corrected line of documentation — each one stays on this wall.

[**How to contribute →**](CONTRIBUTING.md)

</div>
<!-- contributors:end -->

## Star history

The chart is updated automatically by Star History; no image needs committing. Service caching (currently 24 hours) and GitHub's image cache can delay it, so it is not second-by-second live. Click the chart to see the online trend.

<a href="https://www.star-history.com/?type=date&amp;repos=Ebony-Vinyl%2Fdsh-our-free-model">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=Ebony-Vinyl/dsh-our-free-model&amp;type=Date&amp;theme=dark" />
    <img alt="Star growth for dsh-our-free-model" src="https://api.star-history.com/svg?repos=Ebony-Vinyl/dsh-our-free-model&amp;type=Date" />
  </picture>
</a>
