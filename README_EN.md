<div align="center">
  <img src="icon.svg" alt="OFM" width="84">

# Our Free Model · OFM

**Keep your favourite AI models together and switch as you work.**

[**Download the desktop app**](https://github.com/Ebony-Vinyl/dsh-our-free-model/releases/latest) · [Run the standalone service](#standalone-local-service) · [Install the DSH plugin](#install-into-dsh)

[简体中文](README.md) · English

  <a href="https://github.com/Ebony-Vinyl/dsh-our-free-model/releases/latest"><img alt="latest release" src="https://img.shields.io/github/v/release/Ebony-Vinyl/dsh-our-free-model?sort=semver&label=release&color=2f6f4f&style=flat-square"></a>
  <a href="https://www.npmjs.com/package/@ebony-vinyl/dsh-our-free-model"><img alt="npm" src="https://img.shields.io/npm/v/@ebony-vinyl/dsh-our-free-model?label=npm&color=cb3837&style=flat-square"></a>
  <img alt="license" src="https://img.shields.io/badge/license-MIT-263146?style=flat-square">
  <img alt="status" src="https://img.shields.io/badge/status-beta-f0a441?style=flat-square">

</div>

[![Local Studio with model management, smart routing and knowledge retrieval](docs/images/ofm-studio-en.png)](#local-models-and-more-capabilities)

## What this is

You might use one model for code, another for long reads, and a small model you just downloaded for a quick experiment. OFM puts them in the same workspace.

OFM is an open-source AI gateway that runs on your computer. Try a free model, connect your provider accounts and API keys, or run a model locally. Connect your editor and chat apps to OFM’s OpenAI-compatible API to track usage and choose fallback models in one place.

| Choose an edition | Get started |
| --- | --- |
| **Desktop app** | To run a local model in an app, [download the installer](#download) and open Local Studio. |
| **Standalone service** | To use a browser console or connect an editor or script, [start from source](#standalone-local-service) and open the one-time link in your terminal. |
| **DSH plugin** | To switch models in DeepSeek Harness, install via [Discover](#install-through-the-dsh-plugin-market), then open Settings → Our Free Model. |

The desktop app and standalone service both run independently of DSH. Anonymous channels work without an account or API key. Providers determine availability and limits.

## Download

[Latest release and checksums](https://github.com/Ebony-Vinyl/dsh-our-free-model/releases/latest) · [Release history](https://github.com/Ebony-Vinyl/dsh-our-free-model/releases) · [Update help](#how-to-update)

| Platform | File to pick under Assets |
| --- | --- |
| Windows x64 | `Our.Free.Model_<version>_x64-setup.exe` includes the runtime |
| macOS · Apple Silicon | `Our.Free.Model_<version>_aarch64.dmg` is an unsigned, unnotarised community build. See [first launch](docs/install.md#桌面安装包macos社区构建) |
| DSH local package | `dsh-our-free-model-<version>.tgz` for [manual installation](#install-by-hand-local-tarball) |

## 🙏 Sponsors

<table>
<tr>
<td width="25%" align="center" valign="middle">
  <a href="https://beichenapi.com/register?aff=DL49WAC2DQNG">
    <img src="docs/images/sponsor-beichen-logo.png" alt="Beichen API — stable, open and cost-effective multi-model API relay" width="100">
    <br><br>
    <strong>Beichen API</strong>
  </a>
</td>
<td width="75%" valign="middle">

Thanks to [**Beichen API**](https://beichenapi.com/register?aff=DL49WAC2DQNG) for sponsoring this project! As OFM’s official relay partner, Beichen API provides stable, open and cost-effective multi-model API access across Claude, ChatGPT, Grok, Gemini, GLM, Kimi and DeepSeek — ready for one consistent setup in Codex, Gemini CLI, Claude Code and other developer tools.

🎁 **Sign up via our [partner registration link](https://beichenapi.com/register?aff=DL49WAC2DQNG) to get 10% referral cashback while helping keep OFM’s free service running.**

</td>
</tr>
</table>

## Contents

[Quick start](#quick-start) · [Local models and more capabilities](#local-models-and-more-capabilities) · [How to update](#how-to-update) · [Core capabilities](#core-capabilities) · [Model sources](#where-the-models-come-from) · [Interface](#interface) · [Feature guide](#feature-guide)

[Known limitations](#known-limitations) · [Network and privacy](#network-and-privacy) · [Docs](docs/README.md) · [Contributing](#development-and-contributing) · [License](#license) · [Community](#community-and-support) · [Contributors](#contributors) · [Star history](#star-history)

## Quick start

### Desktop installers

After installation, open **Models** to see your choices. To connect an editor, open **API access**, copy the address and key into the client, then copy a model ID from the list. Keep management links and keys private.

### Standalone local service

Use Node.js 22.x starting at 22.19, or Node.js 24 or later. Run these commands from the root of the full repository.

```sh
npm ci
npm run start:standalone
```

Open the one-time management link printed in the terminal. The default port is `18900`. Use the actual address shown at startup. By default, data lives in `~/.our-free-model`, separate from DSH plugin data. The anonymous OpenCode channel also requires Bun. See the [standalone quick start](docs/standalone-quickstart-zh.md) in Chinese.

### Install into DSH

For DSH desktop, follow the Discover instructions below. For dsh web, you can also install a local checkout.

```
dsh plugin --profile web add /absolute/path/dsh-our-free-model
```

Replace `web` with your profile name and restart the app after installation.

### Install through the DSH plugin market

In DSH, open **Discover → Settings → Plugin indexes** and add either source.

- Git `git+https://github.com/Ebony-Vinyl/dsh-our-free-model.git?path=market%2Findex.json`
- JSON `https://cdn.jsdelivr.net/gh/Ebony-Vinyl/dsh-our-free-model@main/market/index.json`

Save the settings, refresh Discover and search for **Our Free Model**. Check that the package name is `@ebony-vinyl/dsh-our-free-model` and select **Install**. DSH selects the latest stable version compatible with your host.

Before pinning a version, check that it is available on [npm](https://www.npmjs.com/package/@ebony-vinyl/dsh-our-free-model).

```sh
dsh plugin add @ebony-vinyl/dsh-our-free-model@3.1.1
```

### Install from npm

Use the official package `@ebony-vinyl/dsh-our-free-model`.

```
dsh plugin --profile web add @ebony-vinyl/dsh-our-free-model
```

Without a version specifier this installs the latest published version.

The bare name `dsh-our-free-model` on npm is packaged by a third party and does not match this repository: its `index.js` and `client.js` are modified, and it carries a `src/channel-visibility.js` this repository never had. Installing it gets you neither the signed manifest check nor in-app upgrades.

### Install by hand (local tarball)

When the host restricts `link:` dependencies or junctions, install a tarball built from audited source into the profile: put the package in `<DSH_HOME>/profiles/<profile>/vendor/`, point the profile's `package.json` dependencies at it, and append `dsh-our-free-model` to `dsh.profile.bundles`.

```json
"dsh-our-free-model": "file:./vendor/dsh-our-free-model-3.1.1.tgz"
```

The filename version follows this repository's `package.json`; do not substitute a same-named npm registry version. Full steps and caveats are in the [install notes](docs/install.md#手工安装本地-tarball).

### When installation fails

`PROFILE_UPGRADE_REQUIRED`, `ERR_PNPM_VIRTUAL_STORE_DIR_MAX_LENGTH_DIFF`, a failing `git ls-remote`, or a profile owned by Electron: causes and fixes are in the [install notes](docs/install.md).

## Local models and more capabilities

### Run your first local model

1. On desktop or in the standalone service, open **Local Studio → Overview** to check available memory and model storage.
2. Go to **Models → Discover** and start with a small chat model. Choose **Review preparation** to check disk, RAM, VRAM and licence requirements before installing.
3. Check llama.cpp under **Engines & settings** and file verification under **Models → Installed**. You can browse the catalog while its trust status is unconfirmed.
4. Open **Chat**, pick a ready model and ask “Can flying fish really fly?” Once it answers, you’ve got your first local model running.

### What can I browse before signing in?

**The public catalog is visible without signing in or starring the repository.** In the desktop or standalone sidebar, open **Models**, expand **NVIDIA NIM · Public capability preview**, then choose **Local Studio · More capabilities**. In the DSH plugin, open **Settings → Our Free Model → EAC models** to browse.

![The public NVIDIA model list with the More capabilities button above the models](docs/images/ofm-models-en.png)

| Local Studio | What you can do |
| --- | --- |
| Smart routing, Task review, Safety review | Estimate difficulty and budget, inspect model choices and review results |
| Web research, Vision | Gather sources or analyse images |
| Knowledge retrieval | Search indexed documents by keyword or configure embeddings for semantic search |
| Structured prediction (experimental) | Validate tables locally. Running a prediction sends the input to NVIDIA. Keep sensitive data out. |

To call NVIDIA services, sign in to GitHub through EAC, star this repository and configure the NVIDIA NIM key in **Aggregated providers**. All three editions support `POST /v1/embeddings`. Enable forwarding first in the DSH plugin. See [model previews and embeddings](docs/features.md#模型预览与向量检索) in Chinese.

## How to update

| Installation | Where to update |
| --- | --- |
| Windows desktop app | Open **App updates**, check for updates and expand the notes. After verification, choose the option to quit and install. |
| Self-managed DSH plugin | Open **Settings → Our Free Model → Plugin upgrade** |
| Package manager or bundled install | Use the [original distribution channel](docs/install.md#整合包托管安装) |
| Standalone service from source | Stop the service, update the source and dependencies, then restart it |

> **Windows 3.1.0 finished downloading but the installer never opened?** The old updater still handles this first upgrade. Download the new installer and `SHA256SUMS` from the [official release](https://github.com/Ebony-Vinyl/dsh-our-free-model/releases/latest), verify the checksum, quit OFM and install over the existing copy. Keep your settings directory.

## Core capabilities

| What you want to do | How OFM does it |
| :--- | :--- |
| [Run a model locally](#run-your-first-local-model) | Check memory requirements before installing, then test it in Chat |
| [Explore more capabilities](#what-can-i-browse-before-signing-in) | Find routing, review, research, vision, retrieval and prediction in Local Studio |
| Talk to a model without a key | The free lane talks to the OpenCode keyless gateway directly; the Kilo free pool goes through Kilo's public gateway. Neither needs an account |
| Use quota you already have | Ten account channels work out of the box: LobsterAI, Qoder, Qoder China, TRAE, Cline, Loomy, Raccoon, MiniMax Code, ZCode, Gemini |
| Use a key you already bought | The aggregate lane ships a registry of 77 providers; a key makes its models appear as `provider/model` in the same list, for example `minimax-cn/MiniMax-M4` |
| Control how much thinking costs | Models with an effort menu get their own level sent as `reasoning_effort`; the rest use a budget ladder that sends a real token ceiling |
| Reuse the models from other tools | The gateway supports Chat Completions, Responses, Anthropic Messages and Embeddings |
| Spend fewer tokens on tool output | `tool_result` is rewritten in place before the request leaves; a 40 KB `git diff` can shed about nine tenths of its bytes |
| Compress a whole transcript | Optionally hand the transcript to a local `headroom` proxy (default `http://localhost:8787`); off by default |
| Fall back automatically | Several models become one `combo:<name>` chain; failures before any content switch silently to the next link |
| See what you used | A local dashboard: token heatmap, total curves, output speed and first-token latency |
| Install community plugins | The plugin centre manages channel, enhancement and page plugins behind a signed index and a Worker sandbox |
| Update OFM | Check for updates and download installers in the Windows app. DSH plugin updates depend on [how you installed it](docs/install.md). |

## Where the models come from

| Lane | Upstream | What it needs |
| :--- | :--- | :--- |
| Local models | A local inference engine | A ready model and sufficient hardware |
| Free lane | The OpenCode keyless gateway | No account required. Default transport uses Bun. |
| Kilo free pool | Kilo AI's public gateway | Nothing |
| EAC | A gateway the project maintainers run | A GitHub login and a star on this repository |
| Ten account channels | Each channel's own official endpoints | An account on that platform |
| Aggregate lane | The official endpoints of 77 providers | Your own API key |
| Fallback chains | Any combination of the lanes above | Nothing extra |

Free quota is granted unilaterally by upstream and can be rate-limited, priced or withdrawn. Kilo's free pool states on its model cards that prompts may be logged by the upstream provider and used to improve their services, so do not send sensitive content. The full destination list, triggers and local credential discovery paths are in [network and privacy boundaries](docs/privacy-and-network.md).

## Interface

Desktop and standalone share a console. Open **Models** for the provider catalog, **Local Studio** for local models or **API access** to connect another tool.

### DSH plugin settings

Find these pages in **Settings → Our Free Model**.

| Page | Purpose |
| :--- | :--- |
| Free models | Free-lane roster; the tank level is the share of reachable models |
| Routing | Fallback chain editor |
| Token savers | Compaction switches (including Headroom), two prompt families, five local answers (suggestion mode checks only the last user message), savings stats |
| EAC models | EAC sign-in, model list, public NVIDIA NIM preview and pool load |
| EAC router | Ten channel cards: login, accounts, model switches, one-click credit claims |
| Aggregate | Provider registry, keys, tests, model discovery, base URL overrides |
| Model workspace (magpie) | Subscription accounts and the local model workbench |
| OFM channel extensions | Channel plugin management |
| Gateway | Gateway switch and key, LAN relay, connect recipes |
| Picks | Three cards: EAC-Desktop, EAC-Pack, EAC-design-world |
| Dashboard | Today and lifetime tokens, average speed, cache hit rate, success rate |
| Request log | Per-request detail: outcome, duration, first token, speed, token split |
| Plugin upgrade | Version check, release notes, one-click upgrade and hot reload |
| Feedback | Sign in to GitHub to submit a bug report or feature request |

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

- **Getting a 429 on a free model?** A burst of requests in one session can trigger a temporary rate limit. Give it a moment or switch models. The plugin restores availability when the next probe succeeds.
- **Thinking and the answer share one output budget.** Some models stay silent for 60–70 seconds while reasoning and send no reasoning frames at all; such turns end with `stop` and an empty body. Raise the per-call output ceiling above 16K, or use a model whose card says `reasoning: false`.
- **The speed column may read —.** A model whose answer lands in one or two large frames, or whose reasoning is not streamed, has no measurable window. The dashboard leaves it blank rather than counting thinking time as output speed.
- **Upstream sessions are isolated per conversation.** A turn without a session id joins one reserved global session and shares upstream state with other id-less turns. Use the session-id call shape when running several sensitive conversations in parallel.
- **Automatic recovery is bounded.** Only a pure-reasoning EOF and a pure-reasoning empty stop are recovered, at most one extra request. Delivered content, tool calls, user cancellation and explicit errors never trigger it.
- **The source is plain JavaScript.** A local plugin has to be. Anyone who can read that directory can read the gateway logic; obfuscation does not solve it.
- **The upgrade trust root is an Ed25519 public key pinned in the plugin.** A manifest must carry the release signature to install, so a poisoned mirror only makes the upgrade fail. Whoever holds the release key can push arbitrary code, which is equivalent to "can push to the repository" in this trust model.
- **Authorisation level depends on the composition.** With a connection service mounted it matches the kernel's `/api`; a minimal composition falls back to a structural fence, and other local processes can still reach it.
- **Qoder CN check-in needs the official client's device identity.** The daily 100 credits require the Qoder CN desktop client to be installed and signed in on the same machine (it writes `runtime-info` / `umid-cache.json`); without that identity the upstream only offers the subscription promo and the plugin cannot claim the daily credits. Once the client is signed in, restart DSH: the plugin reports "already claimed today" instead of claiming twice.

## Network and privacy

The desktop app and standalone service default to `~/.our-free-model`. The DSH plugin stores usage, settings and forwarding keys in `DSH_HOME/our-free-model/`. Request parameters and credentials a feature needs are sent to the corresponding service.

The DSH forwarding listener binds to loopback only, `127.0.0.1:18899` by default, and rejects requests without a key. Rebinding it to a routable address is refused. Cross-machine use requires explicitly enabling the LAN relay, which binds a routable address, requires a separate LAN key on every request, and carries only five model API paths.

Announcement and update manifests, the plugin market index, egress IP probes, account-channel login and inference, and aggregate provider requests each have their own trigger. The full boundary is in [network and privacy boundaries](docs/privacy-and-network.md).

## Disclaimer

- **Check model outputs.** A local engine runs local models. The selected provider handles cloud requests. Either can produce incorrect, outdated or biased information.
- **Keep private information out of prompts.** Providers set limits and decide which models are available. Kilo’s free pool may log prompts to improve the service. Remove passwords, keys, personal details and trade secrets before sending.
- **Check each provider’s usage rules.** Review its terms and quotas before connecting. Violations may lead to rate limits or account suspension.
- **The EAC channel is for GitHub-authorised users only.** The gateway is run by the project maintainers and unlocks with a GitHub login plus a star on this repository, at no cost.
- **OFM is not affiliated with or endorsed by any upstream vendor.** Vendor names and trademarks belong to their owners and are referenced only to describe provenance.

## Development and contributing

Node `^22.19.0 || >=24.0.0` is required. Install development dependencies with `npm ci` in the repository root.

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

OFM is an independent open-source project. Model providers have no affiliation with OFM and do not endorse it.

Per-component provenance and credit records are in [acknowledgements](docs/acknowledgements.md).

## Community and support

<div align="center">
  <img src="docs/images/qq-group-571344798.png" alt="QR code for OFM技术交流[4群] (QQ group: 571344798)" width="220">
  <br>
  <b>QQ group: 571344798 (OFM技术交流[4群])</b>
  <br>
  Scan the QR code to join, discuss OFM, report issues and share tips.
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

<div align="center">
  <a href="https://trendshift.io/repositories/261203"><img alt="GITHUB TRENDING #1, Repository Of The Day" src="docs/images/trendshift-daily-laurel-gold.svg" width="250" height="55"></a>
  <a href="https://trendshift.io/weekly?language=JavaScript"><img alt="Trendshift JavaScript Weekly #1 (October 5-11, 2026)" src="docs/images/trendshift-weekly-2026-10-11-first-gold.svg" width="250" height="55"></a>
  <br>
  <sub>Trendshift JavaScript Weekly #1 · October 5-11, 2026 · Snapshot dated October 11, 2026</sub>
</div>

The chart is updated automatically by Star History; no image needs committing. Service caching (currently 24 hours) and GitHub's image cache can delay it, so it is not second-by-second live. Click the chart to see the online trend.

<a href="https://www.star-history.com/?type=date&amp;repos=Ebony-Vinyl%2Fdsh-our-free-model">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=Ebony-Vinyl/dsh-our-free-model&amp;type=Date&amp;theme=dark" />
    <img alt="Star growth for dsh-our-free-model" src="https://api.star-history.com/svg?repos=Ebony-Vinyl/dsh-our-free-model&amp;type=Date" />
  </picture>
</a>
