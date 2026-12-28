# Pirten 开发者计划 · Magpie 插件

通过 Magpie 使用 **GPT-6.3 Astra**，支持 Responses、流式回复和工具调用。桌面插件支持在原聊天里交接、续接，并在长任务完成时发起一次最终验收。终端启动器 `pirten-codex` 可以为未完成的任务自动创建独立的 Codex 会话。

## 接入 Pirten

在 Pirten 开发者计划完成注册、成年核验与签约，生成 API Key。计划面向个人非敏感编程，脱敏后的对话可按签约授权用于训练、评测及商业许可。[申请 API Key](https://free.pirten.com/contribute)

在 Magpie 中添加供应商插件，然后选择登录方式。使用 Codex 时，最后一条命令可将模型设为 `pirten/gpt-6.3-astra`。其他接入 Magpie 且支持 Responses 的客户端也可以使用该模型。

```sh
magpie plugin add github:Hal-Wang17/magpie-pirten
magpie plugin login pirten
magpie codex pirten/gpt-6.3-astra
```

供应商名为 **Pirten开发者计划**，模型端点为 `https://free.pirten.com/v1/responses`。v0.9.0 提供两种登录方式，模型请求使用你在官网创建的 API Key。

### API Key 登录（第 1 项）

在 Magpie 的 **供应商 → Pirten开发者计划 → 登录** 选择 **Pirten API Key 登录（密钥用量）**，或运行 `magpie plugin login pirten 1`。将选定线路的密钥填入 Magpie。插件通过 `GET /v1/usage` 查询当前密钥的请求、消费、Token 和平均响应。[Pirten 密钥管理](https://free.pirten.com/keys)

### Chrome 临时身份登录（第 2 项）

需要查看通过率或管理多个账号时，选择 **Chrome 临时身份登录（多账号隔离）**，或运行以下命令。

```sh
magpie plugin login pirten 2
```

1. 系统安装的 Google Chrome 会用空白身份打开本机连接页。点击 **登录 Pirten**，在 `free.pirten.com` 完成登录和网站验证，等待仪表盘加载。
2. 在该身份的「API 密钥」页确认分组，复制要绑定的那一把密钥。回到连接页，点击 **已登录，读取账号和分组**。插件请求关闭本次 Chrome 窗口，等 Chrome 保存登录状态后读取统计。若窗口仍在，请手动关闭本次临时窗口。
3. 在自动打开的确认页核对账号统计，选择密钥对应的分组，粘贴刚才复制的 API Key。需要持续刷新账号数据时，勾选 **保留该 Chrome 身份，以便刷新账号统计**，然后点击 **确认绑定到 Magpie**。整个流程有效期为 5 分钟。
4. 添加另一个账号或另一条线路时，重新选择第 2 项。每次从新身份开始。确认页使用单独的临时目录，完成或取消后自动清理。

官网的可用分组目录提供名称与倍率。**密钥和分组的对应关系由你确认**。插件只接收你提交的单把密钥。不同账号可绑定同名线路，同一账号的同一分组共用一张卡片。同名同倍率分组会附加区分标记。分组目录缺失时按密钥区分。已绑定的账号重新登录时会核对原账号和线路。

### 账号统计和身份保留

在 Magpie 账号卡片或 `magpie quota pirten --json` 查看数据。多个分组的账号统计使用同一账号的汇总口径，合计时只计算一次。[Pirten 控制台](https://free.pirten.com/dashboard)

| 绑定时的选择 | 卡片数据 |
| --- | --- |
| 默认清理 Chrome 身份 | 绑定时的账号数字快照和采集时间。刷新时另查当前密钥的用量，重新登录可更新快照 |
| 保留该 Chrome 身份 | 后台用这个身份重新加载官网仪表盘，核对账号后刷新七项统计。插件可复用 60 秒内的完整数据，收到手动刷新请求时重新读取 |

| 卡片字段 | 数据口径 |
| --- | --- |
| 通过率、合格 / 已判会话 | 使用官网质量统计，尚无通过率时显示“统计中” |
| 并发上限 | 官网当前账号上限 / 计划最高上限。Magpie 本地默认并发为 2，路由设置由用户控制 |
| 请求、消费、Token | 今日和累计值，金额按官网统计口径以美元显示，本站免费使用 |
| 平均响应 | 控制台给出的平均耗时，单位为毫秒 |

登录时，系统 Chrome 使用独立资料目录，验证和令牌续期由官网完成。点击读取后，插件通过后台 Chrome 的进程管道读取官网自身发起的指定 GET 请求的响应。账号标识取自 `/api/v1/auth/me`，在本地计算摘要。质量、账号用量和分组目录分别来自 `/contribute/quality`、`/api/v1/usage/dashboard/stats`、`/api/v1/groups/available`。网站密码和二次验证码只在官网输入。Magpie 保存所选 API Key、账号摘要、线路、倍率以及快照或身份标识。

保留的 Chrome 资料位于 `<XDG_CONFIG_HOME>/magpie/pirten-browser/<随机标识>`。默认配置根目录是 `~/.config`。移除账号或重新绑定后，旧资料可能仍在本机。若要清除全部已保存的网页登录状态，退出 Magpie 和这些 Chrome 窗口后清理 `pirten-browser` 目录。再次刷新账号统计前请重新登录。

### 更新与登录问题

- 从旧版本更新时，请在 Magpie 更新 `magpie-pirten`。原有模型密钥可继续使用。旧版 Edge、Chromium 账号可通过第 2 项重新绑定 Chrome 身份来恢复账号统计。
- 插件在常见安装目录查找 Chrome。自定义安装位置可用环境变量 `PIRTEN_CHROME` 指向 Chrome 可执行文件的绝对路径。
- 出现 401 时，插件会等待官网刷新授权并重试。若确认页提示验证失败或读取超时，点击 **返回 Chrome 重新验证** 可在 5 分钟内回到本次身份。确认仪表盘已加载后，再点击读取账号和分组。遇到 Cloudflare 验证失败时，可检查 Chrome 版本、JavaScript 和网络连接，记录验证提示中的错误码。[Cloudflare 验证故障排查](https://developers.cloudflare.com/cloudflare-challenges/troubleshooting/challenge-solve-issues/)

## 在 Codex 桌面端交接

使用桌面交接时，请使用 **Magpie 的 `magpie-pirten` v0.9.0 和 Codex 的 `pirten-handoff` v0.6.0**。已安装桌面交接插件 v0.6.0 时，只需更新 Magpie 供应商插件。选择 `pirten/gpt-6.3-astra` 开始聊天。达到 **80 次成功生成** 或 **最近一次输入 200,000 tokens** 时，先满足的条件触发交接。

准备 Node.js 22 或更高版本，以及支持 `PostModelRequest` 的 Codex 版本。原聊天换窗还需要内置的 `new_context` 工具。在与桌面端共用配置目录的终端运行以下命令。

```sh
codex plugin marketplace add Hal-Wang17/magpie-pirten --ref v0.6.0
codex plugin add pirten-handoff@pirten-tools
```

如果之前固定了更早的桌面插件版本，请先在 Magpie 更新 Pirten 供应商插件。然后依次执行 `codex plugin remove pirten-handoff@pirten-tools` 和 `codex plugin marketplace remove pirten-tools`，再运行上面的两条命令。

在 Codex CLI 中输入 `/hooks`，检查并信任 `pirten-handoff` 的五个命令钩子。重启桌面端，在受信任的项目里新建聊天。计数从插件开始接收事件时算起。

### 选择续接方式

- **共享项目**。保留 Codex 原有配置。缺少 `new_context` 工具时，交接指令要求模型写好文件后停下，提示你新建聊天并发送「阅读 HANDOFF.md 继续执行」。
- **Pirten 专用项目，原聊天换窗（实验性）**。把下面的设置合并到项目根目录的 `.codex/config.toml`。将 `model_post_turn_compact_threshold_percent` 放在首个表头前，已有 `[features]` 时合并对应项。换窗和压缩设置对整个项目生效，在这个项目切换到其他供应商时也会沿用。插件自身只处理 `pirten/gpt-6.3-astra` 的主线程事件。

```toml
model_post_turn_compact_threshold_percent = 0

[features]
token_budget = true
async_compaction = false
```

### 在 Magpie 控制自动交接

打开 **供应商 → Pirten开发者计划 → 插件选项**，设置后保存。开关对使用同一 Magpie 配置目录的 Codex 桌面插件生效。终端启动器 `pirten-codex` 单独管理自己启动的任务。

| 开关 | 默认 | 作用 |
| --- | --- | --- |
| Codex 自动交接 | 开 | 启用 80 次成功生成或 200K 输入触发的交接、续接与最终验收。关闭后停止自动交接，重新开启后从新收到的事件计数 |
| 换窗后自动继续 | 关 | 开启后，原聊天换窗并校验交接文件成功时立即续接。关闭时等待你在原聊天发送下一条任务要求或验收反馈 |

自动继续要求交接开始和换窗完成时都已开启。全自动续接可能产生单独判卷的短会话。首次配置直接使用 Magpie 开关即可。旧项目仍可沿用 `.codex/pirten-handoff.json` 的 `auto_continue`，Magpie 已保存的同名开关优先，包括手动关闭。

Codex 钩子读取 Magpie 的 `settings.json` 中的 `pluginOptions.pirten`。默认目录为 `~/.config/magpie`。使用自定义 `XDG_CONFIG_HOME` 时，请让两个应用指向同一目录。

### 自动指令与任务轮次

开启全自动续接后，典型的长任务会经历以下过程。

| 上下文窗口 | 进入时 | 结束时 |
| --- | --- | --- |
| 起始窗 | 你发来的原任务 | 达到阈值时写入 `HANDOFF.md` |
| 中间窗 | 阅读并核对 `HANDOFF.md`，继续任务 | 再达到阈值时更新交接文件 |
| 终点窗 | 阅读并核对 `HANDOFF.md`，继续任务 | 完成时执行一次最终验收 |

续接、写入交接文件和最终验收都以 `user` 角色发往 Pirten，文字带有 `[pirten-handoff 自动指令]`。Codex 的 `SessionStart` 和 `PostToolUse` 可以提供附加上下文。Magpie 仅将完整匹配本插件模板的独立开发者消息转成 `user`。`Stop` 钩子原生生成的 `user` 消息保留 Codex 的钩子标记。

Codex 的 `turn/start` 代表开始一轮任务，`new_context` 可以在同一轮内更换上下文。一次输入可以跨越多个窗口，桌面端仍可只显示一轮任务。自动指令的 `user` 角色可在发给 Pirten 的 Responses `input` 中观察到。

### 原聊天里发生的操作

1. `PostModelRequest` 统计已完成的模型采样，用响应 ID 去重，缺失时用请求 ID。输入量取最后一次有效的 `token_usage.input_tokens`。一个模型响应可以发起多个工具调用。
2. 达到阈值后，第一个可用的 `PostToolUse` 或 `Stop` 发出一次收尾指令。写文件、回读和换窗仍会产生请求。Codex 按当前项目权限记录目标与验收标准、改动、验证结果、待办及约束。若任务恰好完成，指令要求在文件末尾单独标记 `<!-- pirten-handoff: ready-for-review -->`，文件校验通过后进入验收。
3. 还有工作时，指令要求模型单独调用 `new_context`。`PreToolUse` 校验本次标记、五节标题和非空正文，拒绝缺失、超过 64 KiB 或格式错误的文件。Codex 在本地建立新的上下文窗口，原聊天的可见历史保留。
4. `SessionStart` 在换窗后复核文件摘要。核对通过后重置本地窗口计数，保留「阅读 HANDOFF.md 继续执行」提示。默认等你发来下一条消息，开启全自动模式则立即继续。换窗时缺失已校验的交接文件或文件内容变化时，暂停执行。模型遵循指令、工具可用及写入获准是自动交接的前提。
5. 已续接的窗口在达到下次交接阈值前准备结束时，插件用 `Stop` 发起一次最终验收。模型核对原任务要求和改动，复用有效测试结果，补跑必要检查并汇报。钩子按任务轮次去重，验收期间可以调用工具。若结束回复以 `?` 或 `？` 结尾，则等待用户回答。交接记录发生变化或无法核对时跳过自动验收。

**本地换窗保留 Codex 的线程和根会话 ID。** 一次真实编程测试中，换窗前的记录通过判卷。换窗后 Pirten 分别记录了两段短会话，均因有效提问和助手回复轮数不足而未通过。换窗后又成功生成了 11 次，随后上游返回 HTTP 400「历史上下文引用无效」。尚未确认该错误的原因或 100 次服务端调用额度是否重置。遇到该错误时，请新建独立聊天，发送「阅读 HANDOFF.md 继续执行」。需要独立会话 ID 的长任务可使用下方启动器。

Pirten 建议每段至少有 2 轮真实用户交流和 15 轮助手操作，包含代码修改、工具使用与测试。有效提问、验收反馈以及分段结果由 Pirten 判定。`user` 字段本身无法保证计入有效提问。[Pirten 会话规则](https://free.pirten.com/handoff)

钩子将计数、最近用量、标识符摘要和交接校验信息放在 Codex 配置目录的 `pirten-handoff` 子目录。项目根目录的 `HANDOFF.md` 由同一项目的聊天共用，里面只应记录可分享的进度。桌面插件与启动器同时安装时，启动器为自己启动的任务单独管理交接。

## 用启动器创建独立会话

准备 Node.js 22 或更高版本和可从终端调用的 `codex`。在目标项目的根目录运行下列命令，将引号中的任务替换成自己的编程任务。

```sh
npx --yes --package="https://github.com/Hal-Wang17/magpie-pirten/releases/download/v0.9.0/magpie-pirten-0.9.0.tgz" pirten-codex "修复当前项目中失败的测试，运行测试并汇报结果"
```

`npx` 从 GitHub Release 获取指定版本的启动器。升级时请同时更新 Magpie 中的 Pirten 插件和上述命令的版本。启动器管理从这条命令开始的任务。

### 何时交接

每个新会话从零开始计数，下面任一条件先满足就开始收尾。

| 触发条件 | 计数方式 |
| --- | --- |
| 成功生成 **80 次** | 按 `rawResponse/completed` 的 `responseId` 去重。一次生成可同时调用多个工具。 |
| 最近一次输入达到 **200,000 tokens** | 读取响应的 `usage.inputTokens` 或 `thread/tokenUsage/updated` 的 `tokenUsage.last.inputTokens`。 |

1. 启动器指示 Codex 停止新增工作，核对已发出的工具结果并收尾当前改动。第 80 次生成触发交接时，最多再用 1 次生成收尾、1 次生成报告，合计最多 82 次。输入量提前触发时，收尾最多再用 3 次生成，最晚到第 81 次。
2. 启动器在只读轮次收集结构化报告，校验必填内容后，在项目根目录创建或原子替换 `HANDOFF.md`，再回读核对。文件包含总目标与验收标准、已完成改动、实际验证结果、下一步 1～3 条指令、关键约束与已排查结论。
3. 还有可自主完成的工作时，启动器结束对旧线程的订阅，建立独立线程，附上最新交接记录并自动发送 `阅读 HANDOFF.md 继续执行`。新线程先核对关键源码，再继续任务。后续达到阈值时重复此流程。

### 结束与中断

- 任务在阈值前结束时直接返回。恰好在交接点完成时写入报告后退出。交接报告要求用户决定时，启动器打印待确认事项并以退出码 `2` 结束。
- 收尾超出预算、报告无效或重复、已写入的交接文件被外部改动、模型切换、发生压缩、缺少响应计数、收到审批请求或当前轮次连续 15 分钟没有进度时，启动器停止并说明原因。运行错误的退出码为 `1`。
- 同一项目同时只运行一个启动器。`.pirten-codex.lock` 记录进程号，正常退出或处理到中断后释放。强制终止留下锁时，先核对进程号，确认原进程已结束再清理锁文件。

启动器以当前目录为唯一工作区，任务阶段使用 `workspace-write`、关闭沙箱网络并禁用交互审批，交接报告阶段使用只读沙箱。工作区策略限制写入范围，项目外的读取权限取决于 Codex 和操作系统。请在只包含可分享材料的环境中运行，凭据只在 Magpie 登录提示中输入。

## 计数与上下文

Pirten 公布的单会话上限为累计 100 次调用、输入 250,000 tokens。一次真实编程会话中，66 次成功生成对应官网 66 次请求，实际执行了 69 次工具调用，质量判卷记录助手 64 轮。首次生成并行调用 3 个工具，官网请求数增加 1。另一次隔离编程测试中，35 次成功生成对应官网新增的 35 次请求。其中两次生成各调用两个工具，另两次生成直接回复。插件和启动器按成功生成数估算请求量。失败请求的计数方式、100 次的实际拒绝边界和判卷轮数差异仍待验证。[Pirten 官网](https://free.pirten.com/)

### Pirten 的压缩处理

Pirten 曾对压缩请求返回 HTTP 400，提示“本站不支持上下文压缩，请直接新开一个会话继续”。启动器按最近一次输入判断上下文用量，达到 **200,000 输入 tokens** 时开始交接。

- `pirten-codex` 在专用的 Codex app-server 进程关闭异步压缩，为每个 Pirten 线程关闭轮末压缩，使用 `body_after_prefix` 计数范围并把增长阈值设为 250,000。参数只传给启动器创建的会话，其他供应商继续使用自己的配置。[Codex 配置参考](https://developers.openai.com/codex/config-reference/)
- Magpie 插件只处理发往 Pirten 的请求。普通 Responses 请求中内嵌的 `context_management` 压缩选项会被移除。针对 `/responses/compact`、`compaction_trigger` 或 Codex 元数据明确标注的压缩请求，插件直接返回本地 HTTP 400（`pirten_compaction_unsupported`）。手动压缩也适用。
- 250,000 是模型上下文窗口。实测 Codex CLI 的有效窗口为 237,500，交接点留出约 37,500 tokens 供收尾和生成报告。用量在生成后才上报，单次大输入或工具结果可能直接越过有效窗口。此时 Codex 仍可能尝试强制压缩，启动器会停止，本轮交接文件可能尚未生成。

模型目录中的最大输出 128,000 tokens 参考同型号配置，Pirten 的实际输出上限仍待验证。

## 开发与验证

在源码目录运行 `npm test`。测试覆盖账号登录、统计格式、账号隔离、开关优先级、请求转发、压缩请求识别、计数边界、文件校验、并发回调、自动续接与验收去重。

在 Windows 上使用隔离的 Magpie、系统 Chrome 和本地模拟官网验证了两账号同名线路、普通 Chrome 关窗后读取统计、401 后由页面重试、跨进程刷新、数字快照与临时身份清理。测试使用合成账号和用量数据。真实 Pirten 登录、Cloudflare 验证、线上分组与所选密钥的对应关系、网页登录持续有效期仍需用户在官网确认。

Windows 上的 Codex 桌面端自带 app-server `0.180.0-alpha.5.1` 配合本机模拟 Responses 服务及 Magpie 供应商插件代码，验证了第 80 次生成、200,000 输入 tokens 两个触发点。测试程序按钩子给出的标记和五节要求生成交接文件，检查了两次连续换窗、默认暂停、全自动续接、待确认问题、临界点完成和验收中使用工具的请求序列。真实 Pirten 测试来自此前临时 20,000 tokens 换窗实验。桌面插件自动指令的线上判卷结果尚未验证。

启动器使用 Codex app-server 实验性事件。在同版本 CLI 模拟 226,000 tokens 输入时，默认会话触发压缩，启动器会话能继续收尾。模拟 238,000 tokens 时，插件在本地拦截了强制压缩请求。

## 许可

[MIT](LICENSE)
