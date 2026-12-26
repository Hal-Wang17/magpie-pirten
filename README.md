# Pirten 开发者计划 · Magpie 插件

通过 Magpie 使用 **GPT-6.3 Astra**，支持 Responses、流式回复和工具调用。长任务可从项目根目录运行 `pirten-codex`，由启动器自动写入 `HANDOFF.md`、创建独立的 Codex 会话并继续工作。

## 接入 Pirten

在 Pirten 开发者计划完成注册、成年核验与签约，生成 API Key。计划面向个人非敏感编程，脱敏后的对话可按签约授权用于训练、评测及商业许可。[申请 API Key](https://free.pirten.com/contribute)

首次接入时，在终端安装插件并按登录提示输入 API Key。最后一条命令将 Codex 的模型设为 `pirten/gpt-6.3-astra`。已接入该模型的用户可直接启动长任务。

```sh
magpie plugin add github:Hal-Wang17/magpie-pirten
magpie plugin login pirten
magpie codex pirten/gpt-6.3-astra
```

登录时插件校验密钥格式，Pirten 在实际请求中验证权限。Magpie 中的供应商名为 **Pirten开发者计划**，账号默认并发为 2。插件向 `https://free.pirten.com/v1/responses` 转发原始请求正文，直接返回上游响应。v0.2.0 已移除历史封装、轮数缓存、超限重试和 `history_packing` 选项。

## 自动交接长任务

准备 Node.js 22 或更高版本和可从终端调用的 `codex`。在目标项目的根目录运行下列命令，将引号中的任务替换成自己的编程任务。

```sh
npx --yes --package="https://github.com/Hal-Wang17/magpie-pirten/releases/download/v0.2.0/magpie-pirten-0.2.0.tgz" pirten-codex "修复当前项目中失败的测试，运行测试并汇报结果"
```

`npx` 从 GitHub Release 获取指定版本的启动器。自动交接只作用于这条命令通过 Codex app-server 启动的任务。已经打开的 Codex 桌面聊天和普通 CLI 会话由各自的客户端管理。

### 何时交接

每个新会话从零开始计数，下面任一条件先满足就开始收尾。

| 触发条件 | 计数方式 |
| --- | --- |
| 成功生成 **78 次** | 按 `rawResponse/completed` 的 `responseId` 去重。一次生成可同时调用多个工具。 |
| 最近一次输入达到 **180,000 tokens** | 读取响应的 `usage.inputTokens` 或 `thread/tokenUsage/updated` 的 `tokenUsage.last.inputTokens`。 |

1. 启动器指示 Codex 停止新增工作，核对已发出的工具结果并收尾当前改动。收尾最多再用 3 次生成，最晚到第 79 次，另留 1 次生成交接报告。
2. 启动器在只读轮次收集结构化报告，校验必填内容后，在项目根目录创建或原子替换 `HANDOFF.md`，再回读核对。文件包含总目标与验收标准、已完成改动、实际验证结果、下一步 1～3 条指令、关键约束与已排查结论。
3. 还有可自主完成的工作时，启动器结束对旧线程的订阅，建立独立线程，附上最新交接记录并自动发送 `阅读 HANDOFF.md 继续执行`。新线程先核对关键源码，再继续任务。后续达到阈值时重复此流程。

### 结束与中断

- 任务在阈值前结束时直接返回。恰好在交接点完成时写入报告后退出。交接报告要求用户决定时，启动器打印待确认事项并以退出码 `2` 结束。
- 收尾超出预算、报告无效或重复、已写入的交接文件被外部改动、模型切换、发生压缩、缺少响应计数、收到审批请求或当前轮次连续 15 分钟没有进度时，启动器停止并说明原因。运行错误的退出码为 `1`。
- 同一项目同时只运行一个启动器。`.pirten-codex.lock` 记录进程号，正常退出或处理到中断后释放。强制终止留下锁时，先核对进程号，确认原进程已结束再清理锁文件。

启动器以当前目录为唯一工作区，任务阶段使用 `workspace-write`、关闭沙箱网络并禁用交互审批，交接报告阶段使用只读沙箱。工作区策略限制写入范围，项目外的读取权限取决于 Codex 和操作系统。请在只包含可分享材料的环境中运行，凭据只在 Magpie 登录提示中输入。

## 计数与上下文

Pirten 公布的单会话上限为累计 100 次调用、输入 250,000 tokens。一次真实编程会话中，66 次成功生成对应官网 66 次请求，实际执行了 69 次工具调用，质量判卷记录助手 64 轮。首次生成并行调用 3 个工具，官网请求数增加 1。启动器按成功生成数估算请求量。失败请求的计数方式、100 次的实际拒绝边界和判卷轮数差异仍待验证。[Pirten 官网](https://free.pirten.com/)

插件声明的上下文窗口为 250,000 tokens。实测一组 Codex 配置的有效窗口为 237,500，自动压缩阈值为 225,000。Codex 仍可能发起压缩，Pirten 曾返回 HTTP 400（`invalid_request_error`），提示“本站不支持上下文压缩，请直接新开一个会话继续”。用量事件在生成后抵达，单次大输入可能直接越过交接点。模型目录中的最大输出 128,000 tokens 参考同型号配置，Pirten 的实际输出上限仍待验证。

## 开发与验证

在源码目录运行 `npm test`。测试覆盖插件转发、计数边界、文件写入、事件乱序、进程退出和自动续接。启动器使用 Codex app-server 实验性事件，已用 Windows 上的 Codex CLI `0.180.0-alpha.5.1` 和本地模拟 Responses 服务验证连续两次交接。真实 Pirten 会话用于核对请求计数和压缩响应。

## 许可

[MIT](LICENSE)
