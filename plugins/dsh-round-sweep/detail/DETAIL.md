# 回合清理闸：为什么这么设计

## 问题

模型写探针脚本、临时 dump、半成品草稿是常态；靠"记得收尾"靠不住，因为收尾
只是模型自己的一句话，没有任何东西核对它。所以把收尾变成**必须发生的事件**，
并且由宿主持有一份独立账簿来对账。

## 执法点为什么是 `agent/turn-stopping`

内核源码写明：turn-stopping 在边界提交前被 await；监听器不同意就
`agent.steer(...)`，机器会重读收件箱——有 fresh steering 就再走一步，没有才
真正关轮。这是"不许带着未检视的产物关轮"唯一既受支持、又不会被吞掉的写法。

反过来 `concludeTurn()` 不合适：它会当场结束回合，模型来不及写汇报。

## 为什么删文件只留一个入口

误删的代价远大于漏清。漏清下一轮还能补；误删要靠回收站找回。所以删动作只
存在于 `round_cleanup` 里，且逐项过闸：工作区边界、普通文件、保护目录、保护
文件名、符号链接实路径。逐项拒绝而不是整批失败，是为了不让一条脏数据把整批
清理卡住。

## 为什么用 VisualBasic.FileIO 而不是 SHFileOperation

`[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, OnlyErrorDialogs,
SendToRecycleBin)` 在 pwsh 7 下实测可用（中文文件名成功，回收站里生成
`$I*`/`$R*` 配对），不需要 `Add-Type` 拼 shell32 的 P/Invoke，零依赖。

pwsh 的本地化异常文本回传会乱码，所以脚本内把异常映射成 ASCII 错误码
（`not-found` / `access-denied` / `is-directory` / `failed`），JSON 只走 ASCII。

## 已知边界（不要当它全能）

1. 账簿覆盖不到 shell 造的文件（`pwsh` 一条命令写十个文件，宿主只看到进程）。
   模型申报的路径仍然能被清理，但标 `verified: false`——这是审计线索。
2. 回收站不可用时 Windows 会退化为永久删除。
3. 每轮补 steer 有上限（默认 2 次）。超了就放行：一个闸宁可漏一次，也不能把
   会话卡死在这个钩子上。超限会写一条告警日志。
4. 装载时正在跑的那一轮不把关（工具清单在开轮时快照，那一轮看不到
   `round_cleanup`）。装载后新开的回合才受约束。

## 为什么本地插件必须声明 peerDependencies

宿主不是把 `@deepseek-ai/dsh-*` 塞进 profile 的 `node_modules`，而是在
`dsh-app-boot` 里改写模块解析：只有当插件自己的 `package.json` 把这些包列为
**peer** 时，安装域的包才会被注入给 profile 插件（源码里就是
`readPeerNames(directory).has(name)` 那一条判定）。少写 peer → 装载时
`ERR_MODULE_NOT_FOUND`，插件登记成 `fiberPhase: null`、静默不干活。

## 记账判据为什么是「有 actor」而不是「next() 有返回值」

`fs/write-intent` 等三个 intent 事件是 waterfall：监听器拿到 `next()`，调用它继续
往下走。但 `dsh-tool-fs` 调用时传的续程常量就是 `() => undefined`
（`write.ts:121`），所以 `next()` 恒返回 `undefined`——那是**常态**，不是「没写成」。

第一版按「有返回值才记」写，结果账簿永远是空的：steer 会说「本轮没有文件工具写出的
路径」，模型报个 `nothing` 就过关，整个闸形同虚设。正确的判据只有一个：
`actor` 在不在（它指向发起这次写操作的 `exec`，再经 WeakMap 反查到 agent 与会话）。

## 实机验收（2026-11-27）

| # | 场景 | 结果 |
|---|---|---|
| 1 | 只写文件、不调 `round_cleanup`，直接汇报 | 关轮被 `agent.steer` 拦下，收到 `[回合清理闸]` 指令 |
| 2 | 按指令补检视 | steer 正文列出账簿路径；回执 `keep-all（账簿 1 条）`，放行 |
| 3 | 故意报 `decision=nothing` 而账簿非空 | 打回，正文列出账簿里那条路径 |
| 4 | 交两条、故意只报一条 | 打回并**点名**漏的那条，补齐后通过 |
| 5 | 主代理侧真删一个探针 | `swept；回收站 1/1`，文件消失，`D:\$RECYCLE.BIN` 出现 `$I*`/`$R*` |
