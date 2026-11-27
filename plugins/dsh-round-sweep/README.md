# dsh-round-sweep（回合清理闸）

每轮用完工具、准备汇报时，强制先做一次「本轮产物检视」；垃圾经审计后进
Windows 回收站（可恢复），不是永久删除。

## 它解决什么

模型写探针脚本、临时 dump、半成品草稿是常态，靠"记得收尾"靠不住——因为收尾
只是模型自己的一句话，没有任何东西核对它。这个插件把收尾变成**必须发生的事件**，
并且由宿主持有一份独立账簿来对账。

## 三层闭环

1. **关轮把关**（`agent/turn-stopping`）：本轮用过工具、又没有 `round_cleanup`
   的检视记录 → `agent.steer()` 一条强制检视指令，回合再走一步。每轮最多补
   2 次，用完放行并告警（闸坏了不能把会话钉死）。
2. **对账**（`round_cleanup` 工具）：模型申报本轮清单，五道打回：
   - `decision=nothing` 但宿主账簿非空（漏检）；
   - `decision=nothing` 却交了清单（自相矛盾）；
   - 账簿里**每一条**都必须表态，漏报一条就打回（这条最要紧：交个空清单蒙混
     过去的路被堵死了）；
   - `decision` 和清单对不上（`swept` 却没 junk、`keep-all` 却有 junk）；
   - 一次清超过 20 条（避免一把梭）。
3. **回收站**：删文件只有这一个入口，且逐项过闸——必须在本轮工作区内、存在、
   是普通文件、不在 `.git`/`node_modules`/`.agents`/`graphflow-out` 等保护目录、
   不是 `AGENTS.md`/`package.json`/`cordis.patch.yml` 这类保护文件名；符号链接先
   解到实路径再判一次。不合格的项**不删**，只把理由带回去。

## 账簿怎么来的

- `fs/write-intent` / `fs/edit-intent` / `fs/delete-intent`（`{ prepend: true }`，
  先 `await next()` 再记账）：文件工具真正落盘的写改删。
- `session/event` 的 `tool/call`：本轮到底用没用过工具（决定要不要强制检视）。

**不用 `workspaceChanges`**：它只记录有工作目录、且不是子代理来源的会话，
子代理的回合它看不见。

## 已知边界

- 账簿只看得见文件工具（write/edit/apply_patch）。`pwsh` 里造的文件宿主看不见；
  模型自己申报的路径照样能清，只是标 `verified: false`（审计线索，不是失败）。
- 回收站不可用（网络盘、策略禁用）时 Windows 会退化成永久删除，这是系统行为，
  插件拦不住。要严格控制时，请先确认目标盘回收站可用。
- 本轮没用过工具的回合默认不强制检视（`skipTurnsWithoutTools: true`）：
  纯粹的问答回合没有「一项工作」可检视。
- **插件装载时正在跑的那一轮不把关**：工具清单在每轮开轮时快照，那一轮手里
  还没有 `round_cleanup`，要求它调用看不见的工具只会空转。装载后新开的回合
  才受约束。

## 安装（本地 bundle）

```powershell
# 装（包目录，不要手写 profile 的 package.json）
plugin_manager  { action: install_bundle, target: <path-to-plugin-dir> }
```

**改完代码要重载**：`set_plugin` 先 disabled 再 enabled（`link:` 装的是软链，
指向同一份源文件，重载即生效；不需要重装）。

必备项：`package.json` 里必须声明 `peerDependencies`（`@deepseek-ai/dsh-tools`、
`@deepseek-ai/dsh-llm`，可选 peer）。宿主只在插件**声明为 peer** 时把安装域的
宿主包注入给 profile 插件——少这一条就会 `ERR_MODULE_NOT_FOUND`，而这正是当初
第一次安装 `fiberPhase: null` 的原因。

## 实测记录（2026-11-27）

- `round_cleanup` 出现在模型的工具清单里（`cordis_inspect_list` → `Tool/listTools`）。
- 端到端回收：申报一个探针文件 → 工具起 pwsh（VisualBasic.FileIO）→ 文件从
  工作区消失，`D:\$RECYCLE.BIN\<sid>\` 出现同名 `$R*.txt`（内容与写入一致）
  与 `$I*.txt` 一对，"可恢复"这条成立。
- **回收站按盘符各自独立**：删 `D:` 下的文件只会在 `D:\$RECYCLE.BIN` 里，
  去 `C:\$RECYCLE.BIN` 找会扑空。
- 子代理四轮验收：① 只写文件不检视 → 关轮时被 steer 一条闸门消息；② 补检视后
  账簿正确列出该文件、`keep-all` 通过；③ 故意报 `nothing` → 被打回并列出账簿里那条
  路径；④ 故意漏报一条 → 被打回并点名漏的那条，补齐后通过。
  **闸门、账簿、打回、漏报点名四条链路都实机验过。**
- 自测 `node lib/自测.mjs` 覆盖配置回落、路径规范化、工作区边界、保护项、过闸拒绝
  分支，以及 9 组对账规则；它只跑纯函数，不碰宿主、不删任何真实文件。

## 配置

```yaml
- insert:
    - id: dsh-round-sweep
      name: 'dsh-round-sweep'
      config:
        toolName: round_cleanup
        maxJunkPerCall: 20
        maxSteersPerTurn: 2
        skipTurnsWithoutTools: true
        protectedDirs: ['.git', 'node_modules', '.agents', 'graphflow-out', '.dsh', '.venv']
        protectedNames: ['AGENTS.md', 'package.json', 'cordis.patch.yml']
```

配置项写错一律回落默认值并记一条告警，不会抛错把整个 profile 装崩。

## 结构

| 文件 | 作用 |
|---|---|
| `lib/index.js` | 宿主接线：勾子、工具、提示词段落 |
| `lib/纯函数.mjs` | 路径过闸、配置解析、回收站脚本与调用（零宿主依赖） |
| `lib/自测.mjs` | 纯函数自测，不调用回收站、不删任何真实文件 |

## 自测

```powershell
node lib/自测.mjs
```

自测只跑纯函数（不碰宿主、不删任何真实文件）：配置回落、路径规范化、工作区边界、
保护项、过闸拒绝分支、一个真实临时文件的通过分支（测完自己删），以及 9 组对账规则
（`nothing` 打回、空清单打回、漏报打回、decision 与清单不匹配、超量打回、相对路径
先解析再对账、脏清单不崩）。
