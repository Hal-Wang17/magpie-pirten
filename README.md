# Pirten开发者计划 · Magpie 插件

在 Magpie 中使用 **GPT-6.3 Astra**。插件通过 Pirten 的 `https://free.pirten.com/v1/responses` 接口发送请求，支持流式响应和工具调用，每个账号默认并发 2。

## 安装和登录

1. 在 [Pirten 开发者计划](https://free.pirten.com/contribute) 完成注册、成年核验与签约，生成 API Key。
2. 在终端执行以下命令，按提示输入 API Key。

   ```sh
   magpie plugin add github:Hal-Wang17/magpie-pirten
   magpie plugin login pirten
   ```

3. 在 Magpie 中选择 **Pirten开发者计划 → GPT-6.3 Astra**。完整模型 ID 为 `pirten/gpt-6.3-astra`。登录只检查密钥格式，首次调用时由 Pirten 验证权限。

也可以在 Magpie 的「插件」页面添加 `github:Hal-Wang17/magpie-pirten`，再在供应商页面登录。

Pirten 开发者计划面向个人非敏感编程。根据签约授权，脱敏后的编程对话可用于训练、评测和商业许可。请使用符合计划要求的编程客户端，仅提交有权分享的代码和数据。详见 [Pirten 官网](https://free.pirten.com/)。

## 会话限制和交接

Pirten 公布的单会话限制为 **累计 100 次调用** 和 **输入 250,000 tokens**。按官网的交接模板，助手和工具协作达到 78～80 轮，或当前输入接近 180K～200K tokens 时，建议把进度和下一步写入 `HANDOFF.md`，再开新会话继续。以先达到的一项为准。

- 一次真实编程会话中，模型成功生成 66 次，官网记录 66 次请求，实际执行工具 69 次，质量判卷记录助手 64 轮。首次响应并行发起 3 次工具调用，官网请求数只增加 1 次。这次会话的请求均返回 HTTP 200，可以用成功的模型生成次数粗估官网请求数。100 次上限的实际拒绝边界、失败请求如何计数，以及判卷轮数与请求数相差 2 的原因仍待验证。
- 插件将模型上下文声明为 250,000 tokens。Codex 仍可能按自己的阈值发起自动压缩。实测 Pirten 对压缩请求返回 HTTP 400（`invalid_request_error`），提示“本站不支持上下文压缩，请直接新开一个会话继续”。插件将压缩拒绝、累计调用上限、普通限流和客户端限制原样返回。

## 长会话历史封装

历史封装默认开启，适用于 Responses 请求中以数组传入的 `input`。它沿用[星驰](https://github.com/Hal-Wang17/magpie-xingchi)和 [OmniAI](https://github.com/Hal-Wang17/magpie-omniai) 的处理方式，减少提交的原生历史记录条数。历史原文仍占用上下文，服务端的累计调用次数也会继续增加。

- 没有缓存时原样发送请求。收到 JSON 或 SSE 中明确的 `session_turn_limit_exceeded` 后，分别计算用户消息数与模型记录数。模型记录包括助手消息、推理、引用和工具调用。
- 服务端明确模型记录上限时，插件预留 5 条。若只报告模型已经回复的轮数，则取报告值与实际发送模型记录数中的较小值，减半向下取整，再预留 5 条。例如明确模型上限为 40 时最多保留 35 条模型记录，仅报告已回复 40 轮且实际发送 40 条时最多保留 15 条。
- 较早的历史合并成一条用户消息，按原顺序保存角色、内容、附件引用、工具调用及其结果。该归档占一个用户轮次。用户消息上限为 40 时，触发封装后最多保留最近 35 条原生用户消息和 1 条归档。系统和开发者指令保持原有角色，关联的工具调用和结果一起处理。
- 只有尚未输出且对应记录数能够减少时，插件才自动重试一次。流式响应最多预读 1 秒或 64 KiB，只有在预读范围内收到以空行结束的完整错误事件才允许重试。已经开始输出、预读结束或缺少结尾空行时，能解析的轮数提示只用于后续请求。
- 轮数上限按接口、密钥、模型和计数类别隔离，缓存 1 小时。缓存文件 `pirten-turn-limits.json` 只保存哈希索引、类别、轮数和时间。目录不可写时使用内存缓存。

在 Magpie 的插件选项中切换「长会话历史封装」，或用以下命令查看、关闭和重新开启。

```sh
magpie plugin options magpie-pirten
magpie plugin options magpie-pirten '{"history_packing":false}'
magpie plugin options magpie-pirten '{"history_packing":true}'
```

## 开发和验证

在源码目录使用 Node.js 22 或更高版本运行 `npm test`。测试通过模拟 JSON 和 SSE 响应验证登录、请求转发、历史封装、重试边界和缓存隔离，无需真实密钥。

上面的请求计数和压缩响应来自 Codex 接入 Pirten 的实际会话。历史轮数错误的封装与重试使用模拟响应验证。模型目录中的最大输出 128,000 tokens 参考星驰同型号配置，Pirten 的实际输出上限尚未独立验证。

## 许可

[MIT](LICENSE)
