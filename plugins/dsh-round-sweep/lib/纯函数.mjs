/**
 * 纯函数层：只依赖 node 内置模块，不 import 任何 @deepseek-ai/* 宿主包。
 * 这样 `node lib/自测.mjs` 能直接跑（宿主包只在插件被宿主装载时才可解析）。
 */

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** 配置默认值；patch 里写的项覆盖它。 */
export const 默认配置 = {
  enabled: true,
  toolName: 'round_cleanup',
  policySection: true,
  maxJunkPerCall: 20,
  maxSteersPerTurn: 2,
  skipTurnsWithoutTools: true,
  recycleTimeoutMs: 30000,
  protectedDirs: ['.git', 'node_modules', '.agents', 'graphflow-out', '.dsh', '.venv'],
  protectedNames: [
    'AGENTS.md',
    'package.json',
    'package-lock.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'cordis.yml',
    'cordis.patch.yml',
  ],
}

/**
 * 保护目录名（小写集）。
 * @param 配置 解析后的配置
 */
function 目录集(配置) {
  return new Set((配置.protectedDirs ?? []).map(项 => String(项).toLowerCase()))
}

/**
 * 保护文件名（小写集）。
 * @param 配置 解析后的配置
 */
function 文件集(配置) {
  return new Set((配置.protectedNames ?? []).map(项 => String(项).toLowerCase()))
}

/**
 * 读配置并夹到安全范围。宁可回落默认值也不抛错：apply 抛错会连带整个
 * profile 装载失败。
 * @param 原始 cordis.patch.yml 里的 config 对象
 * @param 记警告 去重告警函数
 */
export function 解析配置(原始, 记警告 = () => {}) {
  const 结果 = { ...默认配置 }
  if (原始 === undefined || 原始 === null) return 结果
  if (typeof 原始 !== 'object' || Array.isArray(原始)) {
    记警告(`配置应当是对象，收到 ${Array.isArray(原始) ? 'array' : typeof 原始}；全部用默认值`)
    return 结果
  }
  if (原始.enabled === false) 结果.enabled = false
  if (原始.policySection === false) 结果.policySection = false
  if (原始.skipTurnsWithoutTools === false) 结果.skipTurnsWithoutTools = false
  if (typeof 原始.toolName === 'string') {
    if (原始.toolName.trim() === '') 记警告('toolName 是空白，回落 round_cleanup')
    else 结果.toolName = 原始.toolName.trim()
  }
  for (const 键 of ['maxJunkPerCall', 'maxSteersPerTurn', 'recycleTimeoutMs']) {
    const 值 = Number(原始[键])
    if (Number.isInteger(值) && 值 > 0) 结果[键] = 值
    else if (原始[键] !== undefined) 记警告(`${键}=${String(原始[键])} 不是正整数，回落 ${默认配置[键]}`)
  }
  for (const 键 of ['protectedDirs', 'protectedNames']) {
    const 值 = 原始[键]
    if (值 === undefined) continue
    if (Array.isArray(值)) 结果[键] = 值.map(项 => String(项))
    else 记警告(`${键} 应当是数组，收到 ${typeof 值}；保持默认`)
  }
  return 结果
}

/**
 * 把任意路径形状落成绝对规范路径；不合格返回 undefined。
 * @param 输入 模型或账簿给的路径
 * @param 基准 会话工作目录
 */
export function 规范路径(输入, 基准) {
  if (typeof 输入 !== 'string' || 输入.trim() === '') return undefined
  const 原 = 输入.trim()
  const 绝对 = path.isAbsolute(原) ? 原 : path.resolve(基准 ?? process.cwd(), 原)
  return path.resolve(绝对)
}

/**
 * 该路径是否落在工作区内（按目录边界比较，同名前缀不算）。
 * @param 目标 规范绝对路径
 * @param 工作区 会话工作目录
 */
export function 在工作区内(目标, 工作区) {
  if (typeof 目标 !== 'string' || 目标 === '') return false
  if (工作区 === undefined || 工作区 === '') return false
  const 根 = path.resolve(工作区)
  const 相对 = path.relative(根, 目标)
  if (相对 === '') return false
  return !相对.startsWith('..') && !path.isAbsolute(相对)
}

/**
 * 该路径是否碰了保护目录 / 保护文件名。
 * @param 目标 规范绝对路径
 * @param 工作区 会话工作目录
 * @param 配置 解析后的配置
 * @returns 命中理由，否则 undefined
 */
export function 命中保护项(目标, 工作区, 配置) {
  const 目录 = 目录集(配置)
  const 文件 = 文件集(配置)
  const 基名 = path.basename(目标)
  if (文件.has(基名.toLowerCase())) return `protected-name:${基名}`
  const 相对 = 工作区 === undefined || 工作区 === '' ? 目标 : path.relative(path.resolve(工作区), 目标)
  for (const 节 of 相对.split(/[\\/]+/)) {
    if (目录.has(节.toLowerCase())) return `protected-dir:${节}`
  }
  return undefined
}

/**
 * 逐项过闸。任何一项不合格都**不删**，只把理由带回去。
 * @param 原始 模型申报的路径
 * @param 账簿 本轮账簿（Map，键为小写绝对路径）
 * @param 工作区 会话工作目录
 * @param 配置 解析后的配置
 * @param 已收 本次已接受路径的小写集合（去重与防重复删）
 * @returns 通过则 `{ path, ok: true, verified }`，否则 `{ path, reason }`
 */
export function 审一项(原始, 账簿, 工作区, 配置, 已收) {
  const 目标 = 规范路径(原始, 工作区)
  if (目标 === undefined) return { path: String(原始), reason: 'invalid-path' }
  if (已收.has(目标.toLowerCase())) return { path: 目标, reason: 'duplicate' }
  if (!在工作区内(目标, 工作区)) return { path: 目标, reason: 'outside-workspace' }
  const 保护 = 命中保护项(目标, 工作区, 配置)
  if (保护 !== undefined) return { path: 目标, reason: 保护 }
  let 信息
  try {
    信息 = fs.lstatSync(目标)
  } catch (错误) {
    return { path: 目标, reason: 错误?.code === 'ENOENT' ? 'not-found' : 'stat-failed' }
  }
  if (信息.isDirectory()) return { path: 目标, reason: 'is-directory' }
  if (!信息.isFile()) {
    // 符号链接：解到实路径后再判一次，别让链接把目标骗到工作区外。
    try {
      const 实 = fs.realpathSync(目标)
      if (!在工作区内(实, 工作区)) return { path: 目标, reason: 'link-outside-workspace' }
      const 实保护 = 命中保护项(实, 工作区, 配置)
      if (实保护 !== undefined) return { path: 目标, reason: `link-${实保护}` }
      if (!fs.statSync(目标).isFile()) return { path: 目标, reason: 'not-a-regular-file' }
    } catch {
      return { path: 目标, reason: 'link-unreadable' }
    }
  }
  const 账簿命中 = [...(账簿?.values?.() ?? [])].some(
    项 => 规范路径(项?.path, 工作区)?.toLowerCase() === 目标.toLowerCase(),
  )
  已收.add(目标.toLowerCase())
  return { path: 目标, ok: true, verified: 账簿命中 }
}

/**
 * 把模型的申报对账成「能过 / 打回」。
 *
 * 这是本插件的**核心规则**，放在纯函数层是为了能脱离宿主自测：
 * · decision=nothing 但账簿非空 → 漏检；
 * · decision=nothing 却交了清单 → 自相矛盾；
 * · 账簿里每条路径都必须表态（漏报就是没检视）；
 * · decision 要和清单对得上（swept 必须有 junk，keep-all 不许有 junk）；
 * · 一次最多清 maxJunkPerCall 条。
 *
 * @param 决策 'swept' | 'keep-all' | 'nothing'
 * @param 申报 inventory 原样（可能是 undefined / 脏数据）
 * @param 账簿 本轮账簿条目数组（`{ path, op }`）
 * @param 配置 解析后的配置
 * @param 工作区 会话工作目录
 * @returns `{ 错误 }` 表示打回；否则 `{ 抽调, 保留 }`
 */
export function 校验申报(决策, 申报, 账簿, 配置, 工作区) {
  const 账簿列 = Array.isArray(账簿) ? 账簿 : []
  const 清单 = Array.isArray(申报) ? 申报.filter(项 => 项 !== null && typeof 项 === 'object') : []
  const 列账 = (项) => `- ${项?.path ?? '?'} （${项?.op ?? '?'}）`
  const 列出 = (列) => 列.slice(0, 30).map(列账).join('\n')
    + (列.length > 30 ? `\n……还有 ${列.length - 30} 条` : '')

  // 规范路径：模型可能写相对路径，也可能写脏东西（一律按工作区解析，解析不出来就丢）。
  const 已规范 = []
  for (const 项 of 清单) {
    const 目标 = 规范路径(项.path, 工作区)
    if (目标 === undefined) continue
    已规范.push({ ...项, 规范路径: 目标 })
  }
  const 路径集 = new Set(已规范.map(项 => 项.规范路径.toLowerCase()))

  if (决策 === 'nothing') {
    if (已规范.length > 0) {
      return { 错误: `decision=nothing 却交了 ${已规范.length} 条清单：本轮产生过文件就报 keep-all 或 swept。` }
    }
    if (账簿列.length > 0) {
      return {
        错误: `decision=nothing 但宿主账簿里本轮有 ${账簿列.length} 条路径，说明检视没做完。逐项过一遍再报：\n`
          + 列出(账簿列) + '\n还要用的写 keep，垃圾写 junk（会被送进回收站）。',
      }
    }
    return { 抽调: [], 保留: [] }
  }

  if (账簿列.length > 0 && 已规范.length === 0) {
    return {
      错误: `清单是空的，但宿主账簿里本轮有 ${账簿列.length} 条路径。逐项过一遍再报：\n` + 列出(账簿列),
    }
  }

  const 漏报 = 账簿列.filter(项 => {
    const 台账路径 = 规范路径(项?.path, 工作区)
    if (台账路径 === undefined) return false
    return !路径集.has(台账路径.toLowerCase())
  })
  if (漏报.length > 0) {
    return {
      错误: `账簿里还有 ${漏报.length} 条路径没表态（每一条都要写 keep 或 junk）：\n` + 列出(漏报),
    }
  }

  const 抽调 = 已规范.filter(项 => 项.verdict === 'junk')
  if (决策 === 'swept' && 抽调.length === 0) {
    return { 错误: 'decision=swept 但清单里没有 junk 项：这轮没有要清的东西就报 keep-all。' }
  }
  if (决策 === 'keep-all' && 抽调.length > 0) {
    return { 错误: `decision=keep-all 但清单里有 ${抽调.length} 项 junk：既然有垃圾就报 swept。` }
  }
  if (抽调.length > 配置.maxJunkPerCall) {
    return {
      错误: `一次最多清 ${配置.maxJunkPerCall} 条（这次 ${抽调.length} 条）。分批：先清最确定的一批，剩下的下一轮再说。`,
    }
  }
  return { 抽调, 保留: 已规范.filter(项 => 项.verdict === 'keep').map(项 => 项.规范路径) }
}

/**
 * 回收站脚本：一次 pwsh 处理整批，逐项回报；错误码用 ASCII，
 * 别把本地化的中文异常塞进 JSON（那东西回传是乱码）。
 */
export const 回收脚本 = [
  "$ErrorActionPreference = 'Stop'",
  // 输出一律 UTF-8：否则中文路径回传会走系统 ANSI 页，变成乱码。
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  '$OutputEncoding = [System.Text.Encoding]::UTF8',
  'Add-Type -AssemblyName Microsoft.VisualBasic',
  '$m = $env:DSH_ROUND_SWEEP_MANIFEST',
  '$items = @((Get-Content -LiteralPath $m -Raw -Encoding UTF8 | ConvertFrom-Json).items)',
  '$out = @()',
  'foreach ($p in $items) {',
  '  try {',
  '    $i = Get-Item -LiteralPath $p -ErrorAction Stop',
  '    if ($i.PSIsContainer) { $out += [pscustomobject]@{ path = $p; ok = $false; error = "is-directory" }; continue }',
  '    [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin)',
  '    $out += [pscustomobject]@{ path = $p; ok = $true; error = $null }',
  '  } catch {',
  '    $code = "failed"',
  '    if ($_.Exception -is [System.Management.Automation.ItemNotFoundException]) { $code = "not-found" }',
  '    elseif ($_.Exception -is [System.UnauthorizedAccessException]) { $code = "access-denied" }',
  '    $out += [pscustomobject]@{ path = $p; ok = $false; error = $code }',
  '  }',
  '}',
  'ConvertTo-Json -InputObject @($out) -Compress -Depth 4',
].join('\n')

/**
 * 解析 pwsh 可执行文件：先看约定路径，再交给 PATH。
 */
export function 找pwsh() {
  const 候选 = [
    'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    'C:\\Program Files\\PowerShell\\7-preview\\pwsh.exe',
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  ]
  for (const 项 of 候选) {
    try {
      if (fs.statSync(项).isFile()) return 项
    } catch {
      /* 试下一个 */
    }
  }
  return 'pwsh'
}

/**
 * 把一批路径送进回收站。走子进程而不是 ctx.subprocess：这里只需要
 * 「起一个 pwsh、读一段 JSON」，不牵扯进程组与终端语义。
 * @param 路径列表 已过闸的绝对路径
 * @param 配置 解析后的配置
 * @param signal 取消信号（工具调用自带）
 * @returns 逐项结果
 */
export async function 送回收站(路径列表, 配置, signal) {
  if (!Array.isArray(路径列表) || 路径列表.length === 0) return []
  const 标记 = randomUUID().slice(0, 8)
  const 清单 = path.join(os.tmpdir(), `dsh-round-sweep-${标记}.json`)
  fs.writeFileSync(清单, JSON.stringify({ items: 路径列表 }), 'utf8')
  try {
    return await new Promise((完成, 失败) => {
      const 子 = spawn(找pwsh(), ['-NoProfile', '-NonInteractive', '-Command', 回收脚本], {
        cwd: os.tmpdir(),
        env: { ...process.env, DSH_ROUND_SWEEP_MANIFEST: 清单 },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
      let 输出 = ''
      let 错误输出 = ''
      let 定时器
      const 收尾 = () => { if (定时器 !== undefined) clearTimeout(定时器) }
      定时器 = setTimeout(() => {
        子.kill()
        收尾()
        失败(new Error(`recycle timed out after ${配置.recycleTimeoutMs}ms`))
      }, 配置.recycleTimeoutMs)
      signal?.addEventListener?.('abort', () => { 子.kill(); 收尾(); 失败(new Error('recycle aborted')) }, { once: true })
      子.stdout.on('data', 块 => { 输出 += 块 })
      子.stderr.on('data', 块 => { 错误输出 += 块 })
      子.on('error', 错 => { 收尾(); 失败(错) })
      子.on('close', 码 => {
        收尾()
        if (码 !== 0) { 失败(new Error(`pwsh exit ${码}: ${错误输出.trim().slice(0, 200)}`)); return }
        try {
          const 解析 = JSON.parse(输出.trim())
          const 列表 = Array.isArray(解析) ? 解析 : [解析]
          完成(列表.map(项 => ({ path: String(项.path), ok: 项.ok === true, error: 项.error ?? undefined })))
        } catch (错) {
          失败(new Error(`recycle manifest unreadable: ${错.message}`))
        }
      })
    })
  } finally {
    try { fs.unlinkSync(清单) } catch { /* 清单丢了也无所谓 */ }
  }
}

/**
 * 本轮检视指令（steer 正文）。模型看得到的就是这段文字。
 * @param 工具名 本插件注册的工具名
 * @param 待检 账簿里本轮的路径
 * @param turn 轮次
 */
export function 检视指令(工具名, 待检, turn) {
  const 清单 = 待检.length === 0
    ? '宿主账簿里本轮没有文件工具写出的路径；但本轮用过工具，仍要确认一遍（shell 造的文件宿主看不见，要你自己报）。'
    : `宿主账簿里本轮有这些路径（自己也再核对一遍 shell 造的文件）：\n${待检.map(项 => `- ${项.path} （${项.op}）`).join('\n')}`
  return (
    `[回合清理闸] 第 ${turn} 轮用了工具，但还没做本轮产物检视。汇报之前必须调用 \`${工具名}\` 一次：\n`
    + `${清单}\n`
    + '逐项判定：还要用的写 keep，探针脚本/临时 dump/过期草稿写 junk。\n'
    + 'decision 取 swept（清过垃圾）/ keep-all（全有用）/ nothing（本轮真没产生文件，仅当账簿为空时可用）。\n'
    + '垃圾由工具送进回收站（可恢复），不要自己 rm/del，也不要删别人的东西。\n'
    + '做完这一步再写你的汇报。'
  )
}
