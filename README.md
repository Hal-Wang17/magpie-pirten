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

供应商名为 **Pirten开发者计划**，模型端点为 `https://free.pirten.com/v1/responses`。三个登录入口都使用官网已签约账号的 API Key 发起模型请求。

### Cloudflare 验证失败时用普通浏览器登录

1. 用日常使用的 Chrome、Edge 或其他受支持的浏览器登录 Pirten，打开「API 密钥」，复制所选线路的密钥。[Pirten 密钥管理](https://free.pirten.com/keys)
2. 回到 Magpie 的 **供应商 → Pirten开发者计划 → 登录**，选择 **第 1 项 Pirten API Key 登录**，将密钥粘贴到 Magpie 的密钥框。也可运行下面的命令。

```sh
magpie plugin login pirten 1
```

第 1 项使用 `GET /v1/usage` 查询当前密钥的请求、消费、Token 和平均响应。卡片上的「查看会话质量」和「打开控制台」可在官网查看通过率、合格 / 已判会话和并发上限。普通浏览器的登录状态由浏览器管理。

第 2 项和第 3 项的专用窗口都由 Playwright 驱动。Cloudflare 的生产验证对自动化浏览器有兼容性限制。若在普通浏览器里也失败，请确认浏览器已更新、允许 JavaScript、网络稳定，并检查拦截扩展。可在「故障排除」中查找错误码。[浏览器支持](https://developers.cloudflare.com/cloudflare-challenges/reference/supported-browsers/) · [验证故障排查](https://developers.cloudflare.com/cloudflare-challenges/troubleshooting/challenge-solve-issues/)

### 系统默认浏览器登录（第 3 项）

在 Magpie 中选择第 3 项，或运行以下命令。

```sh
magpie plugin login pirten 3
```

本机连接页会先等你选择登录方式。选择 **使用普通浏览器登录** 时，页面提供官网链接并结束本次专用窗口登录，随后按上面的第 1 项绑定密钥。等待验证或重试时也可以点击 **改用普通浏览器登录**，插件会结束等待并关闭专用窗口。

如需自动读取线路和账号统计，请按以下步骤操作。

1. 选择 **打开专用窗口自动读取线路**。保留本机连接页，在专用窗口的 `free.pirten.com` 完成登录和网站验证。
2. **保持专用窗口打开**。插件每 350 毫秒检查当前标签页的登录进度。官网确认登录后，插件会在同一标签页自动进入「API 密钥」页，核对账号和可用线路。读取成功后，专用窗口自动关闭。
3. 回到本机连接页，点击要接入的线路。Magpie 保存所选线路的 API Key，连接页只提交一次性的选项编号。从发起登录开始，连接页有效期为 5 分钟。

等待期间只检查本地观察到的官网响应，不会定时刷新登录页。官网再次要求登录或验证时，请在原窗口完成操作。

- **重试读取线路**。网络暂时中断时，插件会在同一窗口自动重试一次。仍未成功或暂无可用线路时，请检查官网提示，回到本机连接页重试。
- **重新打开专用窗口**。如果提前关闭窗口，请点击本机连接页的这个按钮继续。
- 本次连接超时后，在 Magpie 重新选择第 3 项发起登录。

每次登录绑定一条线路。添加其他线路时，在 Magpie 中新增账号并再次选择第 3 项。已绑定线路重新登录时，插件会核对原账号和原线路。线路按官网分组 ID 区分，同组多把密钥共用一张线路卡片。缺少分组 ID 时按密钥记录分别识别。

请先在官网签约并创建所需线路的密钥。插件使用官网“API 密钥”页提供的可用密钥和分组信息，过滤已停用、已过期、额度耗尽或已遮蔽的条目。使用 GPT-6.3 Astra 时请选择支持 OpenAI Responses 的线路。[Pirten 密钥管理](https://free.pirten.com/keys)

**从 v0.7.0 升级**时，原先手填密钥的第 3 项账号仍可通过 `GET /v1/usage` 查询密钥用量。要查看账号质量和并发，请在更新插件后用第 3 项完成一次官网登录，并选择原密钥所在的线路。

连接页使用本机 `127.0.0.1` 的随机端口。环境变量 `BROWSER` 仅影响 Magpie 打开本机连接页的程序。也可运行 `magpie plugin login pirten 3 --no-open`，在同一台设备上手动打开链接。官网专用窗口使用系统 HTTPS 默认应用，支持标准安装位置的 Chrome、Edge 和 Chromium。

### 按密钥名称登录（第 2 项）与账号统计

第 2 项通过 Playwright 打开独立的 Chrome 或 Edge 窗口。请在五分钟内登录 Pirten 并进入控制台。只有一把可用密钥时可以留空名称，有多把时请填写官网的密钥名称。

通过第 2 项或第 3 项的专用窗口完成登录后，可在账号卡片或 `magpie quota pirten --json` 中查看以下七项统计。同一个 Pirten 账号的多条线路展示相同的账号汇总，合计用量时只计算一次。[Pirten 控制台](https://free.pirten.com/dashboard)

| 卡片字段 | 数据口径 |
| --- | --- |
| 通过率、合格 / 已判会话 | 使用官网质量统计，尚无通过率时显示“统计中” |
| 并发上限 | 官网当前账号上限 / 计划最高上限。Magpie 本地默认并发为 2，路由设置由用户控制 |
| 请求、消费、Token | 今日和累计值，金额按官网统计口径以美元显示，本站免费使用 |
| 平均响应 | 控制台给出的平均耗时，单位为毫秒 |

网页登录后，浏览器把 Cookie 等登录状态保存在 Magpie 配置目录下的 `pirten-browser/<随机目录>`，每次登录使用独立配置。请在官网专用窗口输入密码。Magpie 账号保存所选 API Key、浏览器配置标识、账号摘要及线路信息。模型请求只使用所选 API Key。

刷新卡片时，插件用 Playwright 在后台打开同一配置，核对官网账号并读取统计。自动刷新可复用 60 秒内的完整数据，手动刷新会重新查询。网站登录过期或需要再次验证时，请用同一账号重新登录。第 2 项可用 `PIRTEN_BROWSER` 指定浏览器的绝对路径。

移除 Magpie 账号后，专用浏览器配置可能仍在本机。若要清除全部 Pirten 网页登录状态，退出 Magpie 和专用窗口后删除 `pirten-browser` 目录。之后各账号需要重新网页登录才能刷新统计。

## 在 Codex 桌面端交接

使用桌面交接时，请使用 **Magpie 的 `magpie-pirten` v0.8.4 和 Codex 的 `pirten-handoff` v0.6.0**。已安装桌面交接插件 v0.6.0 时，只需更新 Magpie 供应商插件。选择 `pirten/gpt-6.3-astra` 开始聊天。达到 **80 次成功生成** 或 **最近一次输入 200,000 tokens** 时，先满足的条件触发交接。

准备 Node.js 22 或更高版本，以及支持 `PostModelRequest` 的 Codex 版本。原聊天换窗还需要内置的 `new_context` 工具。在与桌面端共用配置目录的终端运行以下命令。

```sh
codex plugin marketplace add Hal-Wang17/magpie-pirten --ref v0.6.0
codex plugin add pirten-handoff@pirten-tools
```

从固定的 旧版本 升级时，先在 Magpie 更新 Pirten 供应商插件。然后依次执行 `codex plugin remove pirten-handoff@pirten-tools` 和 `codex plugin marketplace remove pirten-tools`，再运行上面的两条命令。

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
npx --yes --package="https://github.com/Hal-Wang17/magpie-pirten/releases/download/v0.8.4/magpie-pirten-0.8.4.tgz" pirten-codex "修复当前项目中失败的测试，运行测试并汇报结果"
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

在官网已登录的“API 密钥”页核对了 `/api/v1/auth/me`、`/api/v1/keys` 和 `/api/v1/groups/available` 请求路径和响应状态。Windows 上使用隔离 Magpie、Chrome 和模拟站点验证了登录跳转、同一标签页自动读取线路、成功关窗、提前关窗重试、分组匹配、临时网络失败和七项统计刷新。普通浏览器入口、切换时的取消与清理、密钥用量格式通过本机回环和模拟数据验证。实际 Cloudflare 验证、真实账号的线路选择、登录有效期及密钥用量返回值仍需在线确认。

Windows 上的 Codex 桌面端自带 app-server `0.180.0-alpha.5.1` 配合本机模拟 Responses 服务及 Magpie 供应商插件代码，验证了第 80 次生成、200,000 输入 tokens 两个触发点。测试程序按钩子给出的标记和五节要求生成交接文件，检查了两次连续换窗、默认暂停、全自动续接、待确认问题、临界点完成和验收中使用工具的请求序列。真实 Pirten 测试来自此前临时 20,000 tokens 换窗实验。桌面插件自动指令的线上判卷结果尚未验证。

启动器使用 Codex app-server 实验性事件。在同版本 CLI 模拟 226,000 tokens 输入时，默认会话触发压缩，启动器会话能继续收尾。模拟 238,000 tokens 时，插件在本地拦截了强制压缩请求。

## 许可

[MIT](LICENSE)
