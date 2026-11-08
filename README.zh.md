# dsh-completion-playground（Playground Mode）

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的一个**模式**：全屏裸
prompt 编辑器 + 真实会话轮次。每次「运行」都是一次普通的会话 turn，只是这次模型调用打的是
DeepSeek 的裸补全端点
[`/beta/completions`](https://api-docs.deepseek.com/api/create-completion/)。因为走的是原生
turn，Chat、内置 Trajectory、会话列表、token 统计、取消全都照常工作。

English: [README.md](./README.md)

## 你会得到什么

- **新建会话**：模式选单里多一个 **Playground Mode**；Hero 界面完全保持原样（模式 chip、
  工作区选择器、原生输入框）。
- **对话开始之后**：标签栏多一个 **Completion** 页签，整屏是 prompt 编辑器；自带的 *Chat* /
  *Trajectory* 两个页签原样不动，原生 composer 被腾空——所以不会在台账下面再冒出一个输入框。
- **Logprob** 页签：把 prompt 当**普通一轮**跑，只是顺带向端点要了 `logprobs`，然后把每个位置的
  候选分布画成概率条。它有自己的 `max_tokens` 和候选个数（1–20）。这一轮是真实 turn，所以会进
  Trajectory；分布随 assistant 消息保存，因此切走页签或刷新后概率条还在。
- **运行**：整篇文档作为一条 user 消息发出，补全流式追加回文档；**停止**会取消这一轮并断开上游。
- **max_tokens**（1–4096，这是 Playground 页面自己的 FIM 时代提示）和 **stop 列表**（支持转义），随请求发送。
- **Trajectory**：每次运行 = 一条 user 记录（该轮开始时的整篇文档）+ 一条 assistant 记录（模型的续写）。

## 安装

从 GitHub 装（建议钉 tag）：

```bash
dsh plugin --profile <你的 profile> add github:Zhichii/dsh-completion-playground#v0.3.0
```

或者打开 **Settings → Plugins → Install**，把同一个 spec 粘进去。不钉 `#<ref>` 就跟随默认分支。

包里就是普通 ESM（`index.js`）和手写的浏览器 bundle（`client.js`），**没有构建步骤、没有 install
脚本**，所以安装不需要额外的脚本授权。（git 依赖仍然由 pnpm 安装——那是 DSH 装任何插件的前提。）

### 配置 API key

Host 半通过 harness 的凭据 seam（`ctx.credentials`）解析 `DEEPSEEK_API_KEY`，取不到再退回进程环境
变量；这个值只会发给配置的上游。可选环境变量：

| 变量 | 作用 |
|---|---|
| `DSH_COMPLETION_BETA_BASE_URL` | 上游 base URL，默认 `https://api.deepseek.com/beta` |
| `DSH_COMPLETION_ATTRIBUTION` | 发给上游的 `User-Agent`（白标用） |

## 使用

1. 新建会话 → 选 **Playground Mode**。
2. 在原生输入框里写第一条 prompt。此时该会话已经被 claim，所以**第一条请求就已经钉在补全路由上**。
3. 点 **Completion** 页签 → 整屏编辑器；写完点**运行**（或 `Ctrl/Cmd + Enter`）。
4. 切到 **Trajectory**：这次运行被记成一轮真实 turn。

### stop 里的换行

stop 框是单行的（多行粘贴会被浏览器吃掉换行），所以用转义：

| 框里输入 | 实际发送的 stop |
|---|---|
| `\n` | 一个换行 |
| `\n\n` | 两个连续换行（空行处停） |
| `\nUser:` | 换行 + `User:` |
| `\t` | 制表符 |
| `\\` | 一个字面反斜杠 |

未知转义（如 `\q`）保持原样；最多 16 条，空行不发送。解码在浏览器侧完成，Host 收到真实字符。

## Gemini 模式

同一个包里还带第二个模式 **Gemini 模式**：同样打 `Completion API`，但说的不是裸文档，而是
Gemini 风格的转录：

```
User
<你的消息>

Gemini
**Analyzing
```

- **屏蔽系统提示词**：adapter 完全不读 system / developer 消息，模式的 preset 也不声明任何 prompt
  段落，所以部署平时会注入的内容一个字都不会到达模型；人设和风格改由 few-shot 样例承担。
- **不支持工具调用**：preset 不组合任何工具，adapter 也忽略工具声明与工具结果，请求里没有 `tools`。
- **few-shot 前缀**：模块旁边带一个 `gemini-prefix.md`——一份真实的 Gemini 风格转录（四轮，含
  `<think>` 思考块），每次请求都放在最前面。格式和人设都由它承担，因为这个模式不发系统提示词。
- **postfix**：prompt 以 `Gemini\n<think>\n**Analyzing` 收尾（标题故意不闭合），模型补齐标题、写分析、
  闭合 `</think>`，再输出回答。若把 `geminiPostfix` 设成 `"Gemini\n"`，则 `<think>` 由模型自己吐出，
  存下来的回答就会以该标签开头。
- 两者都可以用行 config 覆盖：

  ```yaml
  - id: completion-plan-b-host
    name: 'dsh-completion-playground'
    config:
      geminiPrefix: |          # 整体替换 shipped 转录
        User
        你是谁
        …
      geminiPostfix: "Gemini\n<think>\n**Analyzing"   # 或者 "Gemini\n" 让模型自己写 <think>
      geminiStops: ['\nUser\n']    # 默认：不让模型替用户说话
      geminiEcho: true               # 把 prefill 的开头回显进回答（默认开）
      geminiMaxTokens: 16384         # 默认输出上限（可配到 65536）
  ```

- **输出上限**：Gemini 模式默认 `16384` 个输出 token（0.3.0 及以前是 `2048`）。补全端点文档对
  `max_tokens` 只要求 `>= 0`，实测 `65536` 也能接受，所以旧的那个 4K 上限是插件自己加的、不是端点的。
  如果某一轮仍然以 `max-tokens` 结束，把 `geminiMaxTokens` 调大（最高 `65536`）即可；这个值只是
  **上限**，不会强迫模型写满。
- shipped 前缀是**稳定前缀**（约 4K token），从第二次请求起应该基本都命中上游的 prompt cache。
- **回显**：adapter 会把 prefill 的开头**当作自己的第一个 text delta 发出去**，所以即使 `<think>` 是写进
  prompt 的，存下来的 assistant 消息也**以 `<think>\n**Analyzing…` 开头**。回显内容由 postfix 推导
  （去掉 `Gemini\n` 角色标签），所以你换 postfix 它自动跟着变；`geminiEcho: false` 可关掉，让 prefill
  不进入消息内容。
- **路由在 Host 侧按会话 preset 决定**：`completion-gemini` preset 挂上时，Host 在**会话层**选好
  `completion-gemini` 这条 provider 路由（`agent.model.select`，写一条 per-session 的
  `model/selection`），之后每次请求只钉 `max_tokens`/`stop`。DSH 0.2 在 step 准备后固定
  provider/model，`agent/request` 里再改会直接抛错，所以路由必须在 step 之前选好。
- 输入框里的模型选择器会跟着这条会话级选择走；部署默认模型不会被改写（那是
  `session.selectModel` 的行为，这里刻意不用）。

preset id 固定为 `completion-gemini`（写进会话记录，所以不改），展示名 `Gemini 模式`。

## 工作原理

```
运行 ──▶ ctx.remote.session.prompt(文档)
     ──▶ Agent loop 组装出一个真实 turn
     ──▶ provider 路由 completion-beta（Host 半）：prompt = 最后一条人类 user 消息
     ──▶ POST {baseURL}/completions   stream: true
     ──▶ assistant 文本流回浏览器，编辑器追加进文档
```

- **Host 半**（`index.js`）：`ctx.llm.registerAdapter(['completion-beta'], adapter)`；一条
  `/completion-plan-b/max-tokens` 路由接收每个会话的 `max_tokens` + `stop` + `logprobs`，并顺手为
  该会话选好路由；一个 **prepended** 的 `agent/request` 监听只钉请求参数，并在模块热重载后**重新
  挂到已存在的 Agent** 上。部署的默认模型始终不被改写（`session.selectModel` 会存成全局默认，
  这里刻意不用）。
- **浏览器半**（`client.js`）：`conversation.input.dock` 里的观察者读会话的 `agentPreset`
  projection、claim 会话；会话有历史后再注册本模式的 `conversation.view` 页签 + 一个
  `conversation.composer` chain 接管把原生 composer 腾空。
- **Logprob 页签怎么拿到分布**：`logprobs` 是 `LlmCallConfig` 里没有的字段，所以它跟 `max_tokens`
  一样走 claim 通道，适配器再用请求自带的 `sessionId` 反查；每个位置的候选分布放进 `finish` 块的
  `replayState`（`{response}`，省略 `blocks`），harness 会把它存到 assistant 消息的 `source` 上。
  于是这一轮是**普通 turn**（进 Trajectory、可取消、计入用量），而浏览器半只是把日志读回来画。
  存进日志的位置数上限 512，超出的只统计数量。
- 为什么做成 provider 而不是自己发 HTTP：harness 替你驱动请求，Trajectory、分页、计量、取消都不
  需要重新实现。代价是 Trajectory 里存的是每一轮的「整篇文档快照」而不是 diff。

## 兼容性

针对 **DSH 0.1.7-rc.2** 开发与验证，并在 **0.2.0-rc.2** 上复核过（见 `engines.dsh`）。绑定的扩展点
（公开但可能随版本移动）：

`conversation.view` / `conversation.composer` / `conversation.input.dock` 三个 slot ·
`agentPreset` session projection · `agent-preset` 声明 · `agent/request` waterfall 与
`LlmCallConfig` · `ctx.llm.registerAdapter` · `ctx.webServer.register` · `ctx.credentials` ·
`session.prompt` / `session.cancel` remote · `session.blank`。

会话一旦提交了第一轮，模式就锁定（harness 不变量，**失败的一轮也会开 turn**）；要换模式请新建会话。

## 开发

```bash
npm test     # 两半的激活 smoke test + stop 转义解码
```

两半都是零依赖：Host 半只用 `ctx` 上可达的服务，浏览器半从不 import harness 的客户端包。

### 没有 pnpm 的部署（开发用）

profile 自己的 patch 层可以按**路径**挂载——`dsh-client-modules` 以 Loader 行的模块位置反查最近的
`package.json`，所以两半都能起来，不需要装包：

```yaml
# <profile>/cordis.patch.yml
- insert:
    - id: completion-plan-b-host
      name: /absolute/path/to/dsh-completion-playground/index.js
    - id: preset-completion-plan-b
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: completion-plan-b
        name: Playground Mode
        description: Fullscreen raw-prompt editor plus a Logprob probe; every Run is a real turn (/beta/completions).
        order: 30
        plugins: []
```

### 调试笔记（踩过的坑）

- **Host 半改动必须重启**：Loader 不会因为文件内容变化重新 import 已加载的 ESM 模块（改 patch 也
  不会），而且 Node 的 ESM 缓存会让"注释掉再插回来"拿到的还是旧代码。用探针确认运行中的版本：
  `curl -s http://127.0.0.1:3080/completion-plan-b/rev`（`404` = 还是旧模块/没挂上）。
- **Host 行必须 `inject: ['llm', 'webServer']`**：只写 `llm` 时冷启动可能先于 webserver 激活，
  `ctx.get('webServer')` 是 `undefined`，路由注册整段被跳过——而插件仍显示 `fiberPhase: active`，
  非常难查。
- **信任校验必须惰性解析**：`ctx.get('connection')` 若在 `apply()` 时一次性捕获，冷启动时它可能还不
  存在（0.2.0-rc.2 实测踩到过），于是 `/max-tokens`、`/leave` 会在**整个进程生命周期**里跳过
  `connection.requestRejection`，对未授权调用者敞开。每次请求现查即可——`webServer` 要在 `inject`
  里等（注册句柄必须拿到），`connection` 不必。
- **客户端行必须 `dsh.client.immediately: true`，且 inject 只写基础服务**：去掉 `immediately`
  会失去"等 UI 包先就绪"的顺序保证，注册 `conversation.view` 可能早于该 slot 声明 → `apply()`
  抛错 → web boot 报 `failed`。另外 `remote.agentPresets` 这类服务在启动第一阶段拿不到，会直接
  让整个插件激活失败。
- **页签不会自动选中**：第三方插件拿不到 `selectView`（`conversation.session.header` 的子条目
  ownerProps 只有 `{children?: never}`），所以每个会话需要手动点一次 Completion / Logprob 页签。
- **preset id 保持 `completion-plan-b`**：它被写进会话的 `agentPreset` projection，改名会让已有
  会话认不出自己的模式；只有展示名是 `Playground Mode`。

## 发布到 npm（可选）

清单已经是 npm-ready（`publishConfig.access: public`、`files` 白名单、无构建）：

```bash
npm publish --access public
```

`repository` / `homepage` / `bugs` 已指向本仓库。发版时在 git 里打 tag，上面的 GitHub 安装命令
才能钉住版本（当前版本对应 `v0.3.0`）。

## 许可证

MIT，见 [LICENSE](./LICENSE)。
