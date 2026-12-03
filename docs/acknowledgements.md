# 致谢与来源记录

README 首页只保留许可证。这份文件承接来源与致谢记录，供追溯使用，不改变任何组件的许可证。

## 感谢

渠道包来自 Jet（iJetLi）的 [dsh-providers-hub](https://github.com/iJetLi/dsh-providers-hub)（MIT）。十个内置账号渠道的登录、账号池与本地网关都在 `vendor/channel-pack/`，条款见该目录的 LICENSE 与 NOTICE.md。豆包渠道是在该包内新写的第十一个，不属于这份上游来源。

另外三个：

- [models.dev](https://github.com/anomalyco/models.dev)（MIT）：模型窗口、输出上限与思考档位的数据来源。
- [9router](https://github.com/decolua/9router)（MIT）：`scripts/probes/` 下 8 个取证脚本是逐字副本，只改了探测的 base URL。文件头保留 MIT 归属；它们 import 9router 自己的模块，只在该项目 checkout 内可运行，不进发行集。
- [magpie-muse-web](https://github.com/JohnWangggg/magpie-muse-web)（上游未声明 SPDX）：`muse-web` 桥接扩展的上游。

## 历史实现来源与兼容参考

以下项目是历史来源或兼容参考。替换记录不消除历史来源，也不等于许可证义务已经结清。

- [opencode2api](https://github.com/jasonxu114514/opencode2api)（GPL-3.0）：免费车道请求整形的历史来源。当前资产改为从 [sst/opencode](https://github.com/sst/opencode)（MIT）生成，见[维护说明](../src/o2a/SYNC.md)与[资产来源](opencode-assets.md)。维护者读过早期源码，不作 clean-room 声明。
- [free-claude-code](https://github.com/Alishahryar1/free-claude-code)（AGPL-3.0-only）：供应商目录与五个本地应答的历史来源。持久化配置键和手工兼容记录仍保留来源说明，不能把这些条目一概说成由当前官方资料重建；见[兼容说明](provider-compatibility.md)与[替换记录](verification/2026-11-18-independent-core.md)。
- [trae-mate](https://github.com/luckymiaow/trae-mate)（MIT）：TRAE 签到流程的早期参考，已重写。
- [dsh-cline-pass](https://github.com/codeOct/dsh-cline-pass)（MIT）：Cline 额度与请求记录的早期参考，已重写。
- [rtk](https://github.com/rtk-ai/rtk)（CLI Apache-2.0，engine BUSL-1.1）：工具输出过滤器的最早参考。`src/token-saver/compact/` 已全部重写，只留 RTK 的输出标记与阈值——那些标记是模型读惯的线格式，改掉会改变模型行为，而不是让代码更原创。替换范围见 [2.8.6 验证记录](verification/2026-11-18-independent-core.md)。

## 更细的记录

- [第三方来源对照](../LICENSES/PROVENANCE.md)：每个文件或范围的来源、条款与边界
- [第三方许可证与源码入口](../LICENSES/README.md)：各组件许可证的落点与全文位置

---

# Acknowledgements

The README front page keeps only the licence. This file carries the provenance and credit records; it does not change any component's licence.

## Thanks

The channel pack comes from Jet (iJetLi)'s [dsh-providers-hub](https://github.com/iJetLi/dsh-providers-hub) (MIT). The login flows, account pools and local gateway for all ten built-in account channels live in `vendor/channel-pack/`; terms are in that directory's LICENSE and NOTICE.md.

Three more:

- [models.dev](https://github.com/anomalyco/models.dev) (MIT) — the data source for model windows, output ceilings and thinking tiers.
- [9router](https://github.com/decolua/9router) (MIT) — the eight evidence scripts under `scripts/probes/` are byte-for-byte copies with only the probe base URL changed. Each keeps its MIT attribution in the file header; they import 9router's own modules, run only inside that project's checkout, and are not in the release set.
- [magpie-muse-web](https://github.com/JohnWangggg/magpie-muse-web) (no SPDX declared upstream) — upstream of the `muse-web` bridge extension.

## Historical sources and compatibility references

The projects below are historical sources or compatibility references. Replacement records do not erase the earlier source, and do not by themselves settle licence obligations.

- [opencode2api](https://github.com/jasonxu114514/opencode2api) (GPL-3.0) — historical source of the free-lane request shaping. The assets are now generated from [sst/opencode](https://github.com/sst/opencode) (MIT); see the [maintenance notes](../src/o2a/SYNC.md) and [asset provenance](opencode-assets.md). The maintainers read the earlier source and make no clean-room claim.
- [free-claude-code](https://github.com/Alishahryar1/free-claude-code) (AGPL-3.0-only) — historical source of the provider directory and the five local answers. Persisted keys and manual compatibility records keep their source history; those entries cannot all be described as rebuilt from current official sources. See [provider compatibility](provider-compatibility.md) and the [replacement record](verification/2026-11-18-independent-core.md).
- [trae-mate](https://github.com/luckymiaow/trae-mate) (MIT) — an early reference for the TRAE check-in flow, since rewritten.
- [dsh-cline-pass](https://github.com/codeOct/dsh-cline-pass) (MIT) — an early reference for Cline quota and request logging, since rewritten.
- [rtk](https://github.com/rtk-ai/rtk) (CLI Apache-2.0, engine BUSL-1.1) — the earliest reference for the tool-output filters. `src/token-saver/compact/` has been rewritten in full; only RTK's output markers and thresholds remain, because those markers are a wire format a model has been trained to read — changing them would change model behaviour rather than make the code more original. Scope in the [2.8.6 verification notes](verification/2026-11-18-independent-core.md).

## Finer records

- [Third-party provenance](../LICENSES/PROVENANCE.md) — source, terms and boundary for each file or scope
- [Third-party licences and source entry points](../LICENSES/README.md) — where each licence lives and where the full text is
