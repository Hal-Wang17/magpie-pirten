# Pirten 开发者计划 · Magpie 插件

通过 Magpie 使用 **GPT-6.3 Astra**，支持 Responses、流式回复和工具调用。桌面插件可以在原聊天里写入交接文件并切换本地上下文。终端启动器 `pirten-codex` 可以为未完成的任务自动创建独立的 Codex 会话。

## 接入 Pirten

在 Pirten 开发者计划完成注册、成年核验与签约，生成 API Key。计划面向个人非敏感编程，脱敏后的对话可按签约授权用于训练、评测及商业许可。[申请 API Key](https://free.pirten.com/contribute)

首次接入时，在终端安装插件并按登录提示输入 API Key。最后一条命令将 Codex 的模型设为 `pirten/gpt-6.3-astra`。已经接入该模型的用户可以直接安装下方的桌面插件。

```sh
magpie plugin add github:Hal-Wang17/magpie-pirten
magpie plugin login pirten
magpie codex pirten/gpt-6.3-astra
```

登录时插件校验密钥格式，Pirten 在实际请求中验证权限。Magpie 中的供应商名为 **Pirten开发者计划**，账号默认并发为 2。插件向 `https://free.pirten.com/v1/responses` 转发请求，保留原始历史并直接返回上游响应。

## 在 Codex 桌面端交接

桌面插件是可选组件。安装后，在项目里直接选择 `pirten/gpt-6.3-astra` 开始聊天。它通过 Codex 官方钩子统计用量，达到 **80 次成功生成** 或 **最近一次输入 200,000 tokens** 时，请 Codex 用项目编辑工具写入并回读五节 `HANDOFF.md`。先达到的条件生效。

准备 Node.js 22 或更高版本，以及支持 `PostModelRequest` 的 Codex 版本。原聊天换窗还需要内置的 `new_context` 工具。在与桌面端共用配置目录的终端运行以下命令。

```sh
codex plugin marketplace add Hal-Wang17/magpie-pirten --ref v0.4.1
codex plugin add pirten-handoff@pirten-tools
```

从固定版本 v0.4.0 升级时，先执行 `codex plugin remove pirten-handoff@pirten-tools` 和 `codex plugin marketplace remove pirten-tools`，再执行上面的两条命令。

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

**默认等候用户反馈。** 换窗完成后，插件会暂停当前任务，保留原聊天和续接提示。直接在原聊天发送新的任务要求、测试反馈或验收意见即可，Codex 会同时收到交接提示。已完成的工作无须开启下一段。

**可选的全自动续接。** 如果希望换窗后立即继续工作，在项目根目录创建 `.codex/pirten-handoff.json`，写入以下内容。换窗前后都读取到布尔值 `true` 才会自动续接。删除该文件或改成 `false` 可恢复默认行为。

```json
{ "auto_continue": true }
```

真实测试发现，自动续接可能产生零用户轮次的独立判卷记录。全自动模式和终端启动器都无法代替用户提供有效的验收反馈。

### 原聊天里发生的操作

1. `PostModelRequest` 统计已完成的模型采样，用响应 ID 去重，缺失时用请求 ID。输入量取最后一次有效的 `token_usage.input_tokens`。一个模型响应可以发起多个工具调用。
2. 达到阈值后，第一个可用的 `PostToolUse` 或 `Stop` 发出一次收尾指令。第 80 次是触发点，写文件、回读和换窗仍会产生请求。Codex 按当前项目权限写入目标与验收标准、改动、验证结果、待办及约束。任务已完成或需要你决定时，在写完记录后结束。
3. 还有工作时，指令要求模型单独调用 `new_context`。`PreToolUse` 校验本次标记、五节标题和非空正文，拒绝缺失、超过 64 KiB 或格式错误的文件。Codex 在本地建立新的上下文窗口，原聊天的可见历史保留。
4. `SessionStart` 在换窗后复核文件摘要。核对通过后重置本地窗口计数，保留「阅读 HANDOFF.md 继续执行」提示。默认等你发来下一条消息，开启全自动模式则立即继续。换窗时缺失已校验的交接文件或文件内容变化时，暂停执行。模型遵循指令、工具可用及写入获准是自动交接的前提。

**本地换窗保留 Codex 的线程和根会话 ID。** 一次真实编程测试中，换窗前的记录通过判卷。换窗后 Pirten 分别记录了两段短会话，均因有效提问和助手回复轮数不足而未通过。换窗后又成功生成了 11 次，随后上游返回 HTTP 400「历史上下文引用无效」。尚未确认该错误的原因或 100 次服务端调用额度是否重置。遇到该错误时，请新建独立聊天，发送「阅读 HANDOFF.md 继续执行」。需要独立会话 ID 的长任务可使用下方启动器。

Pirten 建议每段至少有 2 轮真实用户交流和 15 轮助手操作，包含代码修改、工具使用与测试。钩子发出的续接指令不能代替本人的提问或验收反馈。默认暂停可以避免仅由交接提示发起下一段请求，最终判定由 Pirten 根据每段实际交流给出。[Pirten 会话规则](https://free.pirten.com/handoff)

钩子将计数、最近用量、标识符摘要和交接校验信息放在 Codex 配置目录的 `pirten-handoff` 子目录。项目根目录的 `HANDOFF.md` 由同一项目的聊天共用，里面只应记录可分享的进度。桌面插件与启动器同时安装时，启动器为自己启动的任务单独管理交接。

## 用启动器创建独立会话

准备 Node.js 22 或更高版本和可从终端调用的 `codex`。在目标项目的根目录运行下列命令，将引号中的任务替换成自己的编程任务。

```sh
npx --yes --package="https://github.com/Hal-Wang17/magpie-pirten/releases/download/v0.4.1/magpie-pirten-0.4.1.tgz" pirten-codex "修复当前项目中失败的测试，运行测试并汇报结果"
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

在源码目录运行 `npm test`。测试覆盖请求转发、压缩请求识别、供应商隔离、计数边界、文件写入、事件乱序、进程退出和自动续接。启动器使用 Codex app-server 实验性事件。Windows 上的 Codex CLI `0.180.0-alpha.5.1` 配合本地模拟 Responses 服务完成了两次连续交接。模拟输入达到 226,000 tokens 时，默认会话触发压缩，启动器会话能继续收尾。模拟输入达到 238,000 tokens 时，插件在本地拦截了强制压缩请求。桌面端自带的同版本 Codex app-server 加载正式插件后，分别在模拟第 80 次生成和 200,000 输入 tokens 时写入文件，原聊天换窗并暂停，收到下一条用户消息后携带交接提示继续。另验证了项目显式开启全自动续接的行为。工具回调和回复结束两种触发路径均通过验证。禁用本地换窗时，用模拟响应验证了写文件并提示手动续接的流程。真实 Pirten 会话另用临时的 20,000 tokens 阈值观察换窗与判卷，生产阈值的完整流程由模拟上游验证。

## 许可

[MIT](LICENSE)
