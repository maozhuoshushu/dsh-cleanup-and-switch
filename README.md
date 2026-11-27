# dsh-cleanup-and-switch

两个 self-contained 的 [DeepSeek Harness](https://github.com/deepseek-ai)（DSH）Host 插件：

| 插件 | 一句话 |
|---|---|
| [`dsh-round-sweep`](plugins/dsh-round-sweep) | 每轮用完工具、汇报之前，**强制**先做一次本轮产物检视；垃圾进回收站（可恢复），不是永久删除。 |
| [`dsh-subagent-model-switch`](plugins/dsh-subagent-model-switch) | 给子代理热切 LLM 路由（provider / model / reasoning effort），不重建 Agent、不新开会话。 |

两者都是零依赖纯 ESM、无构建步骤、Host 侧单文件逻辑，装完即可用。

## 安装

两个包都按 DSH 的本地 bundle 形态分发：包内的 `dsh.bundle.patch` 指向一份
`cordis.patch.yml`，由宿主把它插进 profile 的插件树。

```text
plugin_manager  action: install_bundle  target: <本包目录的绝对路径>
```

也可以把包目录复制进 `<profile>/node_modules/` 并在 profile 的 `package.json` 里
用 `link:` 或 `file:` 登记，效果相同。

> ⚠️ **本地插件要 `import` 宿主包，必须在自己的 `package.json` 里声明
> `peerDependencies`**（可选的 `peerDependenciesMeta`）。宿主只对**声明为 peer** 的包
> 才把安装域的宿主包注入给 profile 插件；少这一条会 `ERR_MODULE_NOT_FOUND`，而
> `plugin_manager` 仍显示 `enabled: true`、`fiberPhase` 停在 `null`，**一声不吭**。
> 两个包的 `package.json` 里已经写好了。

改完代码不用重装：`plugin_manager  action: set_plugin  target: include:<id>  enabled: false`
再 `enabled: true` 即重新装载。

## dsh-round-sweep（回合清理闸）

### 它解决什么

模型写探针脚本、临时 dump、半成品草稿是常态，"记得收尾"靠不住——因为收尾只是模型
自己的一句话，没有任何东西核对它。这个插件把收尾变成**必须发生的事件**，并且由宿主
持有一份独立账簿来对账。

### 三层闭环

1. **关轮把关**（`agent/turn-stopping`）：本轮用过工具、又没有 `round_cleanup` 的
   检视记录 → `agent.steer()` 一条强制检视指令，回合再走一步。每轮最多补 2 次，用完
   放行并告警（闸坏了不能把会话钉死）。
2. **对账**（`round_cleanup` 工具）：模型申报本轮清单，五道打回。
3. **回收站**：删文件只有这一个入口，且逐项过闸；不合格的项**不删**，只把理由带回去。

### 账簿从哪来

- `fs/write-intent` / `fs/edit-intent` / `fs/delete-intent`（`{ prepend: true }`，
  先 `await next()` 再记账）——文件工具真正落盘的写改删。
- `session/event` 的 `tool/call`——本轮到底用没用过工具（决定要不要强制检视）。

刻意**不用** `workspaceChanges`：它只记录有工作目录、且不是子代理来源的会话，子代理
的回合它看不见，而这里要管的恰恰包括子代理。

### 已知边界

- 账簿只看得见文件工具（`write` / `edit` / `apply_patch`）。shell 里造的文件宿主看不
  见；模型自己申报的路径照样能清，只是标 `verified: false`（审计线索，不是失败）。
- 回收站不可用（网络盘、策略禁用）时 Windows 会退化成永久删除，这是系统行为，插件拦
  不住。
- 本轮没用过工具的回合默认不强制检视：纯问答回合没有「一项工作」可检视。
- **插件装载时正在跑的那一轮不把关**：工具清单在每轮开轮时快照，那一轮手里还没有
  `round_cleanup`，要求它调用看不见的工具只会空转。

## dsh-subagent-model-switch（子代理模型热切换）

普通会话切模型 = 往该 Session 追加一条 `model/selection`；子代理会话被 subagent 路由
独占（`session/agent-busy`），所以本插件直接对驻留 Agent 调 `agent.model.select(...)`，
切换落在那一次会话日志上，下一次模型请求生效。

```text
switch_subagent_model  agent: reviewer                                   # 读当前路由 + 列 provider
switch_subagent_model  agent: reviewer  provider: your-provider          # 列该 provider 的模型
switch_subagent_model  agent: reviewer  provider: <p>  model: <id>       # 就地切换
switch_subagent_model  agent: reviewer  provider: <p>  model: <id>  reasoning_effort: max
```

拒绝的情形：目标不是子代理（提示改用模型选择器）、子代理已冷态（提示先 `send_message`
唤醒同一会话）、provider/model/effort 预检失败（会话未改动）、命中 `allowedModels`
白名单之外。

## 许可

MIT。见 [LICENSE](LICENSE)。
