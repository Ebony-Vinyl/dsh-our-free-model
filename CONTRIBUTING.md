# 贡献指南

感谢你愿意花时间。这份文档说明怎么把改动送进来，以及它会被怎样检查。

先读[仓库工作规则](AGENTS.md)：它写明了本仓库对范围、验证与发布的约束，比这份文档更优先。

## 环境

需要 Node `^22.19.0 || >=24.0.0`。仓库没有构建步骤，也没有运行时依赖，克隆下来就能跑。

```
git clone https://github.com/Ebony-Vinyl/dsh-our-free-model.git
cd dsh-our-free-model
node -v
```

## 提交前自查

这三条是 PR 的最低门槛，都不出网、不消耗免费额度：

```
npm run test:contributor
npm install && npm run typecheck
git diff --check
```

`test:contributor` 跑全部离线套件，外加目录结构、来源与 adapter 隔离检查。`typecheck` 只覆盖 `adapter/` 接缝，不代表覆盖了整个插件。`git diff --check` 挡掉行尾空白与冲突标记。

`npm test` 比 `test:contributor` 多跑发布套件（清单、升级链、目录完整性）。它需要发布签名，所以普通贡献者跑它会红——这不是你的问题，用 `test:contributor` 即可。

真实上游自检会出网并消耗免费额度，属于刻意行为：

```
node scripts/host-selftest.mjs
```

## 改动边界

**不要碰发布记录。** `feed/manifest.json`、`catalog/integrity.json`、`catalog/dsh-plugin.json`、`catalog/provenance.json` 由维护者在可信 main 上用发布私钥重签。贡献者不需要也不应该持有私钥。修改发布文件后 `release-readiness` 会红，这是真实失败，由维护者准备签名记录，不是重跑能消失的。

**改了发布文件就要重新生成清单。** 清单是发布者对每个文件字节数与 SHA-256 的承诺。改了发布文件却没重跑 `build-manifest`，客户端会下到新文件、拿旧哈希去校验，于是这一版的一键升级对所有旧用户都失败。这类问题在提交前由 `--check` 挡住。

**不要把包名改成带 scope 的。** 仓库树是裸包 `dsh-our-free-model`，`client-lint` 与 `catalog` 套件都按裸名钉死。npm 渠道发布的是同一份已审树在 `@ebony-vinyl/` scope 下的改名产物，由脚本处理，不要手改。

**不要加构建步骤。** `client.js` 是手写的 ModuleLoader bundle，没有编译环节。加一层构建会让"解压即用"这个前提失效。

**不要为同一能力再建一套并行实现。** 写新模块前先检索同职责实现与调用方，决定复用、补齐、替换还是保留。

## 提交信息

用 `type: 简述` 的形式，`type` 取 `feat`、`fix`、`docs`、`test`、`chore`、`refactor` 之一。正文说明改了什么、为什么改，以及怎么验证的。一次提交只做一件事。

## PR 流程

1. 从 `main` 切分支，改动尽量小且边界清楚。
2. 完成上面的自查，确认 `test:contributor` 全绿。
3. 开 PR，说明动机、改动范围与验证方式。涉及行为的改动请附上可复现步骤。
4. 等 CI。`offline`、`typecheck`、`standalone-frontend` 与 `release-readiness` 会分别运行。
5. 按 review 意见修改。合并前请把 `main` 的最新提交合进来。

CI 的首次运行可能需要维护者批准，`gh pr checks` 显示 no checks 时先确认是不是这个原因。

## CI 检查项

PR 中文自动审查的启用、模型密钥、完整分析报告和验证方式见 [OpenCode PR 自动审查](docs/opencode-pr-review.md)。它只维护一条机器人评论，不能代替下面的代码检查和人工审查。

| 检查 | 跑什么 | 谁负责 |
| :--- | :--- | :--- |
| `offline` | `test:contributor` | 贡献者 |
| `typecheck` | `tsc --noEmit`，只覆盖 adapter | 贡献者 |
| `standalone-frontend` | 独立服务前端类型与构建 | 贡献者 |
| `release-readiness` | `test:release`，真实清单与升级链 | 维护者 |

`release-readiness` 失败表示发布准备尚未完成，不代表你的代码有问题。分工与签名补丁的准备流程见[贡献者检查与发布签名](docs/contributor-ci-signing.md)。

## 测试

新增行为要带测试，并且**证明这个测试会失败**：把修复回退掉，测试必须变红。做不到这一点的断言通常没在测它声称要测的东西。

离线套件都跑在本地替身上，不出网。合成上游能覆盖故障与机制，不能代替真实账号行为——两者在报告里要分开说。

## 文档

改动影响使用者可见行为时，同步更新 README 与[功能详解](docs/features.md)。改动影响安装方式时更新[安装说明](docs/install.md)。只改文档的 PR 不需要重新签名发布记录。

## 安全问题

安全相关问题不要开公开 issue。请通过仓库的 Security 页面私下报告，或在 QQ 群里先联系维护者。请在报告里说明影响范围、复现方式与你的判断依据。

## 许可证

提交即表示你同意以本仓库的 MIT 许可证发布你的贡献。如果引入了第三方代码，请在 PR 里说明来源与许可证，并同步更新[第三方来源对照](LICENSES/PROVENANCE.md)。
