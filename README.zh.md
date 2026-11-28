# dsh-next-prompt

<img src="icon.svg" width="72" height="72" alt="下一句预测图标" />

给 [DeepSeek Harness](https://github.com/deepseek-ai)（DSH）用的「下一句预测」插件。
每轮回答结束后，它会预测你最可能输入的下一句，并用 **Tab** 一键填入；预测请求复用上一轮
完全相同的请求前缀，因此命中 provider 的 prompt cache，新增 token 很少。

思路和 Claude Code、Codex 的 prompt suggestion 一样：冻结当前请求，只追加一小段预测指令，
流式返回；如果模型开始调用工具而不是预测，就立刻取消并重做。

## 原理

```text
捕获的请求（system + tools + messages）   ← 一个字节都不改，命中缓存
  + 刚生成的 assistant 回答
  + 一条预测指令
        ↓
一次很短、绝大部分命中缓存的模型调用
        ↓
SSE → 输入框内淡灰 ghost → Tab 填入
```

- **冻结请求**：监听 `llm/stream`，保存主循环最后一次真实调用的完整 `messages`、`system`、
  `tools`、`toolHistory`。
- **轮次边界预测**：在 `agent/turn-stopping` 时原样重放，只在末尾追加最终 assistant 回答和
  「预测用户下一句」的指令，因此前缀全部可命中缓存。
- **工具调用即取消**：流里出现第一个 tool-call chunk 就 abort。第一次保留 tools（为了缓存）；
  一旦检测到任何工具调用，立刻丢掉 tools、用更严格的「不许用工具、只写用户口吻」指令重试。
  provider 以文本形式泄漏的原生工具调用标记（如 DeepSeek 的 `<｜｜DSML｜｜ ...>` token）
  也按同样方式取消，并在最终文本里过滤掉。
- **角色干净的兜底**：完整重放仍带着主 assistant 的身份和长回答，模型偶尔会继续写 assistant
  的分析。如果结果含工具标记、预测指令标记或明显的 assistant 元分析，会再发一次**不带 tools**
  的小请求：专用「prompt suggester」system prompt + 最近几轮的精简 transcript。它无法调用工具，
  也不继承主 assistant 的身份；代价是这一次没有大前缀缓存。
- **SSE 推送**：只推给正在看这个会话的页面；没人看就不发预测请求。
- **Tab 填入**：页面端把预测渲染成输入框内的内联 ghost，并通过 Composer 公开的
  `inputActions.insertText()` 写入，是一次可撤销的草稿编辑。

## 实测数据

DeepSeek Flash（`deepseek-account`，关闭思考）上跑了 9 次真实预判 + 2 次定向探针：

| 场景 | 预测 | 缓存读 | 新增输入 | 输出 | 延迟 |
|---|---|---|---|---|---|
| Python 装饰器回答后 | “Now show me a decorator example that takes arguments, like @retry(times=3).” | 12,160 | 435 | 20 | 719 ms |
| 中文·数据库索引 | “不要调用任何工具。用两句话解释什么是 HTTP 的幂等性。” | 12,672 | 389 | 17 | 661 ms |
| 中文·useEffect 循环排障 | “不要调用任何工具。用一句话说明 useEffect 的清理函数什么时候执行。” | 12,800 | 838 | 16 | 857 ms |
| 自然对话·改写文案 | “再短一点，控制在 10 个字以内” | 9,472 | 2,771 | 10 | 1,087 ms |
| 自然对话·正式化 | “再帮我写一句英文版，也发给客户。” | 12,160 | 546 | 11 | 779 ms |
| 自然对话·翻译 | “再帮我写一句客户回复的邮件开头，语气礼貌一些。” | 12,416 | 865 | 14 | 886 ms |

- 稳定状态下缓存命中 **93%–99%**；新会话第一轮为 77%。
- 单次预测 **0.55–1.1 秒**；取消后重做约 1.7 秒。
- 工具调用探针：**836 ms** 内检测并取消，未输出文本。
- 取消重做探针：第一次确实调用了工具（`toolCalls: 1`），严格重试后拿到文本，重试那轮缓存读
  13,568、新增输入仅 144 token。

预测质量取决于模型。在一次人为测试里，用户每轮都重复同一句「不要调用任何工具」，模型被这个
句式带偏，续了一个通用问题；换成自然对话后连续 3 轮都准确预测了下一句。插件会刻意模仿用户的
语言和句式。

## 安装

要求：带 Web/Desktop 表面的 DSH profile（需要 `llm`、`webServer`、`agents` 服务）。已在
macOS + DSH `0.2.1-rc.4` 上验证。

这是一个本地 bundle，暂未发布到 npm。克隆仓库后让 DSH agent 安装目录：

```bash
git clone https://github.com/kyonasa-pmeng/dsh-next-prompt.git
```

然后对 agent 说：

> 安装 `/absolute/path/to/dsh-next-prompt` 这个 DSH bundle。

Agent 会执行 `plugin_manager install_bundle`，需要 Full access。安装后刷新一次页面，让浏览器
半加载新的 bundle。

## 使用

- 一轮回答结束后，空输入框里会出现淡灰色 ghost 文字，与宿主 placeholder 对齐。
- 草稿为空且光标在编辑器里时，按 **Tab**，预测会作为一次普通草稿编辑插入；确认/修改后自己发送。
- 一开始输入文字，ghost 就消失；它只在草稿为空且会话空闲时显示。
- 只预测页面当前打开的会话；切换会话会移动订阅，关闭页面会取消正在进行的预测。

## 调参

目前没有 Config schema，参数是 [`index.js`](index.js) 顶部的常量：

| 常量 | 默认值 | 含义 |
|---|---|---|
| `MAX_OUTPUT_TOKENS` | `128` | 单次预测的输出上限 |
| `MAX_SUGGESTION_CHARS` | `240` | UI 截断长度 |
| `SUGGESTION_TTL_MS` | 10 分钟 | 页面刷新后建议的保留时间 |
| `REQUEST_TTL_MS` | 30 分钟 | 捕获请求的最长复用时间 |
| `MAX_ATTEMPTS` | `4` | 工具调用/推理强度重试预算 |

预测调用使用 `reasoningEffort: 'off'`；如果某条路由不支持，会自动退回 provider 默认值。

## 限制

- ghost 是绝对定位的覆盖层，对齐宿主的 placeholder，不是 Lexical 编辑器里的真实节点。它只显示
  文本，草稿一旦非空就消失；按 Tab 时通过公开的 `InputActions.insertText()` 真正写入草稿。
- 收益依赖 provider 的 prompt cache；上面的数字来自 DeepSeek 的缓存路由。
- 每轮会多一次「绝大部分命中缓存」的请求；没有页面在看会话时不会生成。如果缓存结果被判定无效，
  角色干净的兜底是一次很小的无缓存请求；两次都失败则不显示 ghost，而不是显示错误内容。
- 工具调用取消和内联 ghost 已人工验证；最终 Tab 写入和 ghost 的像素级对齐是 best-effort，
  因为当前测试环境没有浏览器自动化。
- 预测只是提示，不会自动发送，提交前请自行确认；指令要求用用户口吻，但模型仍可能写错。

## 排查

- **一轮结束后没有 ghost。** 先确认页面停留在你以为的会话，然后检查 Host 源上的
  `GET /plugins/next-prompt/events?session=<session-id>` 是否返回 `200`。Host 半把
  `llm`、`webServer`、`agents` 声明为注入服务，等它们就绪后才激活；返回 `404` 就是 Host 半
  没有激活。重新启用插件行并刷新一次页面。
- **刚刚安装或替换过 bundle。** 刷新页面，让浏览器半加载新的 bundle。
- **确认启用状态。**
  `plugin_manager set_plugin include:next-prompt enabled:true`。
- **预测存在但看不到。** ghost 只在草稿为空、Composer 处于 `plain` 阶段且会话空闲时显示。
  清空草稿或等本轮结束。

## 停用与卸载

```text
plugin_manager set_plugin include:next-prompt enabled:false
plugin_manager remove_bundle target:dsh-next-prompt
```

之后刷新页面。

## 文件

| 文件 | 作用 |
|---|---|
| [`index.js`](index.js) | Host 半：捕获、重放、取消/重试、SSE 路由、按会话状态 |
| [`client.js`](client.js) | 浏览器半：SSE 订阅、内联 ghost 覆盖层、Tab 填入 |
| [`cordis.patch.yml`](cordis.patch.yml) | 插入 `next-prompt` 行的 bundle patch |
| [`locale/en.json`](locale/en.json), [`locale/zh.json`](locale/zh.json) | Plugin Manager 元数据 |
| [`icon.svg`](icon.svg) | 原创图标 |

没有构建步骤，也没有运行依赖：Host 是纯 ESM，Client 是纯浏览器 JavaScript。

## License

[MIT](LICENSE) © 2026 kyonasa-pmeng
