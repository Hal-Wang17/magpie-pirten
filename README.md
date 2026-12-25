# Pirten 开发者计划 · Magpie 插件

在 Magpie 中使用 **GPT-6.3 Astra**。插件通过 Pirten 的 `https://free.pirten.com/v1/responses` 接口发送请求，支持流式响应和工具调用，每个账号默认并发 2。

## 安装和登录

1. 在 [Pirten 开发者计划](https://free.pirten.com/contribute) 完成注册、成年核验与签约，生成 API Key。
2. 在终端执行以下命令，按提示输入 API Key。

   ```sh
   magpie plugin add github:Hal-Wang17/magpie-pirten
   magpie plugin login pirten
   ```

3. 在 Magpie 中选择 **Pirten 开发者计划 → GPT-6.3 Astra**。完整模型 ID 为 `pirten/gpt-6.3-astra`。登录只检查密钥格式，首次调用时由 Pirten 验证权限。

也可以在 Magpie 的「插件」页面添加 `github:Hal-Wang17/magpie-pirten`，再在供应商页面登录。

Pirten 开发者计划面向个人非敏感编程。根据签约授权，脱敏后的编程对话可用于训练、评测和商业许可。请使用符合计划要求的编程客户端，仅提交有权分享的代码和数据。详见 [Pirten 官网](https://free.pirten.com/)。

## 长会话历史封装

**如果 Pirten 提示单会话累计调用达到 100 次，请新开会话。** 插件遇到累计调用限制、普通限流或客户端限制时，直接返回服务端的提示。

历史封装默认开启，适用于 Responses 请求中以数组传入的 `input`。它沿用[星驰](https://github.com/Hal-Wang17/magpie-xingchi)和 [OmniAI](https://github.com/Hal-Wang17/magpie-omniai) 的处理方式。

- 首次请求原样发送。收到 JSON 或 SSE 中明确的 `session_turn_limit_exceeded` 后，分别计算用户轮数与模型记录数。模型记录包括助手消息、推理、引用和工具调用。
- 服务端明确上限时按该上限预留 5 轮。若只报告模型已经回复的轮数，则取报告值与实际发送模型记录数中的较小值，减半向下取整，再预留 5 轮。例如明确模型上限为 40 时保留最多 35 条模型记录，仅报告已回复 40 轮且实际发送 40 条时保留最多 15 条。
- 较早的历史合并成一条用户消息，按原顺序保存角色、内容、附件引用、工具调用及其结果。该归档占一个用户轮次。系统和开发者指令保持原有角色，关联的工具调用和结果一起处理。封装会改变消息结构，历史原文仍占用上下文。
- 只有对应记录数能够减少且尚未输出时，插件才自动重试一次。流式响应最多预读 1 秒或 64 KiB，开始输出后收到的轮数提示只用于后续请求。
- 轮数上限按接口、密钥、模型和计数类别隔离，缓存 1 小时。缓存文件 `pirten-turn-limits.json` 只保存哈希索引、类别、轮数和时间。目录不可写时使用内存缓存。

在 Magpie 的插件选项中切换「长会话历史封装」，或用以下命令查看、关闭和重新开启。

```sh
magpie plugin options magpie-pirten
magpie plugin options magpie-pirten '{"history_packing":false}'
magpie plugin options magpie-pirten '{"history_packing":true}'
```

## 开发和验证

在源码目录使用 Node.js 22 或更高版本运行 `npm test`。测试通过模拟 JSON 和 SSE 响应验证登录、请求转发、历史封装、重试边界和缓存隔离，无需真实密钥。

模型目录中的上下文 1,050,000 和最大输出 128,000 token 参考星驰同型号配置。Pirten 的实际额度、上下文限制与错误格式以服务端返回为准。当前版本尚未使用真实 Pirten API Key 进行端到端验证。

## 许可

[MIT](LICENSE)
