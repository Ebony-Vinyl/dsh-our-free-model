# C10 真 Key 验收

在包含 C10 改动的 OFM 仓库根目录使用 Node 22.19 或兼容的 Node 24。离线自检的 Node 命令也可在 macOS 和 Linux 终端运行。在线验收需要自己有权使用的 NVIDIA NIM API Key，可能消耗账户额度。脚本在内存装配实际 OFM 网关，临时推理端口仅绑定本机。请用另一扇专用终端运行它。

## 先运行离线自检

```powershell
node scripts/verify-multimodal-live.mjs --dry-run
$LASTEXITCODE
```

看到离线标记与退出码 0 即可。脚本在合成服务上实际运行英语和中文朗读、英语转写、图片理解、模型目录，并检查上游拒绝时的安全错误格式。离线音频是测试音，转写和视觉结果来自夹具。

## 准备样本并运行在线验收

1. 录下约 3 秒公开测试句 “Hello OFM”。导出为 16,000 Hz、单声道、16 位 PCM WAV，文件名为 `asr-en.wav`。已有公开录音时，可以用 FFmpeg 转换。去掉私密背景声音。样本保存在验收者指定的位置，脚本只读此文件。
2. 在专用终端，按系统选择下方的 PowerShell 或 Bash 命令，在隐藏提示中输入已授权的 Key。密钥只随当前进程环境传给 Node。把录音放在仓库根目录，或在命令中填实际路径。
3. 检查输出中五条必测记录的 `status` 和最终退出码。运行完关闭专用终端。

```powershell
$nimInput = Read-Host '输入 NVIDIA NIM API Key' -AsSecureString
try {
  $env:NVIDIA_NIM_API_KEY = [System.Net.NetworkCredential]::new('', $nimInput).Password
  node scripts/verify-multimodal-live.mjs --live --asr-wav './asr-en.wav' --asr-expect 'Hello OFM'
  $nimExitCode = $LASTEXITCODE
  Write-Host "验收退出码 $nimExitCode"
} finally {
  Remove-Item Env:NVIDIA_NIM_API_KEY -ErrorAction SilentlyContinue
  $nimInput.Dispose()
}
```

macOS 和 Linux 的 Bash 可用以下命令。在 macOS 默认终端先运行 `bash`。

```bash
(
  read -r -s -p '输入 NVIDIA NIM API Key ' NVIDIA_NIM_API_KEY
  printf '\n'
  export NVIDIA_NIM_API_KEY
  node scripts/verify-multimodal-live.mjs --live --asr-wav './asr-en.wav' --asr-expect 'Hello OFM'
)
printf '验收退出码 %s\n' "$?"
```

如需同时探测已有本地运行器，可先在专用终端设置 `$env:OFM_C10_LOCAL_RUNNER_URL = 'http://127.0.0.1:11434/v1'`。脚本只读该运行器的 `/v1/models` HTTP 状态，使用无需凭据的回环或允许的数字私网地址。LM Studio 默认端口是 1234，llama.cpp 是 8080。结束时随该终端清除。运行器的模型能力、真实加载、卸载和性能由人工另外验证。

## 核对结果

每行 JSON 有能力名、公开模型 ID、状态、HTTP 状态码、耗时毫秒、MIME、字节数和固定错误码。上游探测接口未公开给脚本的 HTTP 元数据记为 `null`。真实 Key、原音频、完整提示和模型回答保留在进程内。要共享验收证据，只保存脱敏输出，并注明日期、提交、账号地区和已获准使用的能力范围。

| 必测能力 | 通过条件 |
| --- | --- |
| `tts:en-US` | Aria 返回有效 44.1 kHz PCM16 WAV |
| `tts:zh-CN` | Siwei 返回有效 44.1 kHz PCM16 WAV。中文听感另在有权限的产品环境人工确认 |
| `asr:en-US` | 转写命中 “Hello OFM”，语言为 `en-US`，返回正数时长 |
| `vision:png` | MiniMax 对脚本生成的红色 PNG 只回答英文 `red`。忽略大小写和首尾空白，允许结尾有一个句号或感叹号。含否定词或其他颜色的回答判定失败 |
| `model-discovery` | 本机 `/v1/models` 同时列出 TTS、ASR 和 Vision 对应标签 |

退出码 0 表示五项必测通过。退出码 1 表示必测项失败或未完成。退出码 2 表示启动参数、样本或 Key 有缺失或不合规。探测单列为 `probe:*`，ASR HEAD 返回 `UNSUPPORTED` 时继续看真实上传结果。可选本地探测单列，查看状态确认是否需要补验。

| 状态 | 核对项 |
| --- | --- |
| `AUTH_DENIED` | 核对 Key 有效性、账户权限和所在区域对对应模型的开放情况 |
| `RATE_LIMIT` | 按 NVIDIA 账户配额与退避时间稍后单独复测 |
| `NETWORK` 或 `TIMED_OUT` | 核对终端到登记 NVIDIA HTTPS 地址和本地回环的连通性 |
| `UNSUPPORTED` | 结合探测入口和实际推理两条记录判断 |
| `FAILED` | 按失败能力核对 WAV 音色、采样格式、公开测试短语或模型目录 |

## 独立端与 60 秒录屏

```powershell
node --import ./scripts/lib/offline-preload.mjs scripts/multimodal-demo.mjs
```

打开终端提供的一次性管理链接。首次启动可先处理免责声明和公告，再开始录屏。页面的「离线演示」标签供观众辨认。只录浏览器内容，保持终端和一次性登录链接在画面外。

| 时间 | 操作 |
| --- | --- |
| 0–18 秒 | 打开「多模态工作室 → 语音」，上传演示 WAV，点「转写音频 → 发送转写文本 → 朗读回复 → 播放」 |
| 18–32 秒 | 切换「视觉」，点「使用示例图片」，选 NVIDIA 视觉模型，填写一个短问题并点「分析图片」 |
| 32–47 秒 | 打开「本地模型中心」，显示 Ollama 在线与目录，配置启用后点「设为默认」和「卸载」 |
| 47–60 秒 | 回到工作室点「接入 Agent」，选择语音接口并复制模板，画面保留 `OFM_API_KEY` 占位符 |

为录屏快速制作一个替身 WAV，可在另一终端运行以下命令。这个测试音仅用于离线演示。

```powershell
node --input-type=module -e "import {toneWav} from './scripts/multimodal-demo.mjs'; import {writeFileSync} from 'node:fs'; writeFileSync('demo-asr.wav',toneWav(16000))"
```

日常独立端用 `node packages/standalone/cli.mjs --port 0 --no-lan` 启动。打开其一次性管理链接。经授权在独立端供应商页保存 Key 后可人工查看在线工作室。该入口按产品原有流程保存到受权限保护的设置文件。只想验证真 Key 并让凭据留在内存时，运行上面的在线脚本。记录验收命令所对应的 Git SHA。正式安装升级还需维护者对最终发布字节签名。
