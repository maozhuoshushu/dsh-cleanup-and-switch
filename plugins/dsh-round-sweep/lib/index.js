/**
 * dsh-round-sweep —— 回合清理闸
 * ==================================================================
 * 【本地插件】不是从插件市场装的。
 *
 * 一句话：本轮用过工具，汇报（给用户或父代理）之前必须先做一次
 * 「本轮产物检视」，把垃圾送进 Windows 回收站；漏检就不许关轮。
 *
 * ── 为什么是「检视」而不是「别弄脏」 ────────────────────────────────
 * 模型写探针脚本、临时 dump、半成品草稿是常态，靠自觉收尾靠不住。
 * 所以把动作变成**必须发生的事件**：宿主自己记一份本轮账簿（fs 写改删
 * intent + 工具调用计数），模型必须用 round_cleanup 对账；对不上（账簿里
 * 有却没人提、或账簿非空却说"无文件"）直接打回，不算通过。
 *
 * ── 三层闭环 ────────────────────────────────────────────────────────
 * 1) `agent/turn-stopping`：本轮用过工具、又没检视过 → `agent.steer(...)`
 *    一条强制检视指令。内核源码写明这是受支持的逆控制：steer 进 nextStep
 *    后循环会再走一步；不 steer 才真正关轮。每轮最多补 steer
 *    `maxSteersPerTurn` 次，用完就放行并告警——闸坏了不能把会话钉死。
 * 2) `round_cleanup`：模型申报本轮清单。三项校验（decision=无文件但账簿
 *    非空 / 清单是空的 / 一次清太多），逐条给理由。
 * 3) 回收站：**只有这个工具会删文件**，且删之前逐项过闸（工作区内、
 *    是普通文件、不在保护目录、不是保护文件名）。用
 *    Microsoft.VisualBasic.FileIO.FileSystem::DeleteFile(..., SendToRecycleBin)，
 *    可回收，不是永久删除。
 *
 * ── 已知边界 ─────────────────────────────────────────────────────────
 * · 账簿只看得见「文件工具」的写改删；pwsh 里造的文件看不见，模型自己
 *   申报的路径照样能清理（只是标 verified:false）。
 * · 回收站不可用时 Windows 会退化成永久删除，这是系统行为，插件拦不住。
 * · 工具清单是每轮开轮时快照的：插件装载时正在跑的那一轮手里还没有
 *   `round_cleanup`，所以只对「装载之后才开轮」的回合把关（见 装载时刻）。
 *
 * 安全：零依赖、不联网、不开端口；钩子里任何异常都只记日志并放行，
 * 绝不把错误抛回 cordis（一个字写错不该把宿主拦在门外）。
 */

import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { 审一项, 校验申报, 检视指令, 解析配置, 送回收站 } from './纯函数.mjs'

export const name = 'round-sweep'

/** 只在这几个服务在架时挂勾子；缺一个就整条闸不装，不让宿主半残。 */
export const inject = ['tools', 'fs', 'systemPrompt', 'sessions']

/**
 * 挂载回合清理闸。
 * @param ctx cordis 上下文
 * @param config cordis.patch.yml 里的 config
 */
export function apply(ctx, config) {
  const 已报 = new Set()
  const 记警告 = (文) => {
    if (已报.has(文)) return
    已报.add(文)
    try { ctx.logger?.warn?.(`dsh-round-sweep: ${文}`) } catch { /* 日志失败也不抛 */ }
  }
  const 配置 = 解析配置(config, 记警告)
  if (配置.enabled !== true) return
  const 工具名 = 配置.toolName
  /**
   * 本插件挂载的时刻。工具清单是每轮开轮时快照的：装载时正在跑的那一轮
   * 手里还没有 `round_cleanup`，steer 会要求模型调用一个它看不到的工具。
   * 所以只对「装载之后才开轮」的回合把关。
   */
  const 装载时刻 = Date.now()

  /** sessionId → 会话态。 */
  const 会话 = new Map()
  /** exec → agent：fs intent 的 actor 只给对象，靠它反查是谁在动文件。 */
  const 发起者 = new WeakMap()

  /**
   * 取（必要时建）一个会话态。
   * @param session 会话
   */
  function 取态(session) {
    let 态 = 会话.get(session.id)
    if (态 === undefined) {
      态 = { turn: 0, 账簿: new Map() }
      会话.set(session.id, 态)
    }
    return 态
  }

  /**
   * 取本轮账簿；没有就建，只留最近 5 轮（长会话不能把内存吃掉）。
   * @param 态 会话态
   * @param turn 轮次
   */
  function 取簿(态, turn) {
    let 簿 = 态.账簿.get(turn)
    if (簿 === undefined) {
      簿 = { turn, files: new Map(), toolCalls: 0, inspected: false, steers: 0, 开轮时刻: undefined }
      态.账簿.set(turn, 簿)
      const 键 = [...态.账簿.keys()].sort((甲, 乙) => 甲 - 乙)
      while (键.length > 5) 态.账簿.delete(键.shift())
    }
    return 簿
  }

  /**
   * 记一笔文件变动；记完这一轮就必须重新检视。
   * @param session 会话
   * @param 路径 绝对路径
   * @param op 写 / 改 / 删
   */
  function 记账(session, 路径, op) {
    if (session === undefined || typeof 路径 !== 'string' || 路径 === '') return
    const 态 = 取态(session)
    if (态.turn === 0) return
    const 簿 = 取簿(态, 态.turn)
    簿.files.set(路径.toLowerCase(), { path: 路径, op })
    簿.inspected = false
  }

  // ── 会话事件：轮次起止 / 工具调用计数 ────────────────────────────────
  ctx.on('session/event', (session, event) => {
    try {
      if (event.type === 'turn/start') {
        const 态 = 取态(session)
        态.turn = event.data.turn
        const 簿 = 取簿(态, 态.turn)
        簿.开轮时刻 = Date.now()
        return
      }
      if (event.type === 'tool/call') 取簿(取态(session), event.data.turn).toolCalls += 1
    } catch (错误) {
      记警告(`会话事件处理失败：${String(错误?.message ?? 错误)}`)
    }
  })

  ctx.on('session/disposed', (session) => { 会话.delete(session.id) })

  // ── 账簿来源：fs 写改删 intent（覆盖所有会话，含子代理）──────────────
  // 记账**不看** next() 的返回值：tool-fs 调 waterfall 时带的默认续程是
  // `() => undefined`（dsh-tool-fs/write.ts:121），undefined 是常态而不是
  // 「没写成」。workspace-changes 也是无条件 capture，跟着它走。
  const 挂一笔 = (事件名, op) => {
    ctx.on(事件名, async (target, actor, next) => {
      const 意图 = await next()
      try {
        if (actor !== undefined) {
          const agent = 发起者.get(actor)
          if (agent?.session !== undefined) {
            const 实际 = typeof ctx.fs?.processPath === 'function' ? ctx.fs.processPath(target) : target.displayPath
            记账(agent.session, 实际, op)
          }
        }
      } catch (错误) {
        记警告(`记账失败（${事件名}）：${String(错误?.message ?? 错误)}`)
      }
      return 意图
    }, { prepend: true })
  }
  挂一笔('fs/write-intent', 'write')
  挂一笔('fs/edit-intent', 'edit')
  挂一笔('fs/delete-intent', 'delete')

  // ── 记下 exec → agent，让上面的 actor 反查得通 ──────────────────────
  ctx.on('tools/pre-execute', async (exec, next) => {
    try {
      if (exec?.agent !== undefined) 发起者.set(exec, exec.agent)
    } catch { /* 反查表丢了顶多标 verified:false */ }
    return next()
  })

  // ── 工具：唯一会删文件的入口 ────────────────────────────────────────
  const 工具 = defineTool({
    name: 工具名,
    description:
      'Close out one unit of work before reporting: declare what this turn produced and let the host recycle the junk. '
      + 'Call it once after finishing the work and before writing the report. '
      + 'decision=nothing only when this turn produced no files at all; keep-all when every file is still needed; '
      + 'swept when something was junk. inventory must list every file this turn wrote or edited — the host keeps an '
      + 'independent ledger and rejects omissions, so every ledger path needs its own keep or junk verdict. Junk goes to the '
      + 'Windows recycle bin (recoverable), never a permanent delete. Refused: directories, paths outside the workspace, '
      + 'protected directories, protected filenames.',
    parameters: {
      decision: {
        type: 'string',
        required: true,
        enum: ['swept', 'keep-all', 'nothing'],
        description: 'swept = junk was sent to the recycle bin; keep-all = every produced file is still needed; nothing = this turn produced no files.',
      },
      inventory: {
        type: 'array',
        description: 'Every file this turn produced or edited, each with a verdict. Required for swept and keep-all.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            path: { type: 'string', required: true, description: 'Absolute or workspace-relative path.' },
            verdict: {
              type: 'string',
              required: true,
              enum: ['keep', 'junk'],
              description: 'keep = still needed; junk = probe script, temp dump, superseded draft.',
            },
            reason: { type: 'string', description: 'One short line: why this verdict.' },
          },
        },
      },
      note: {
        type: 'string',
        description: 'Optional one-line note for the report: what remains, or why nothing was produced.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          turn: { type: 'integer', required: true },
          decision: { type: 'string', required: true },
          ledger: { type: 'integer', required: true },
          swept: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { type: 'string', required: true },
                recycled: { type: 'boolean', required: true },
                verified: { type: 'boolean', required: true },
                error: { type: 'string' },
              },
            },
          },
          kept: { type: 'array', items: { type: 'string' } },
          rejected: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { type: 'string', required: true },
                reason: { type: 'string', required: true },
              },
            },
          },
          note: { type: 'string' },
        },
      },
      render: (args, value) => {
        const 行 = [`第 ${value.turn} 轮：${value.decision}（账簿 ${value.ledger} 条）`]
        if (value.swept.length > 0) 行.push(`回收站 ${value.swept.filter(项 => 项.recycled).length}/${value.swept.length}`)
        if (value.kept.length > 0) 行.push(`保留 ${value.kept.length}`)
        if (value.rejected.length > 0) 行.push(`拒删 ${value.rejected.length}`)
        if (typeof value.note === 'string' && value.note !== '') 行.push(value.note)
        return [{ type: 'text', text: 行.join('；') }]
      },
    },
    async execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error(`${工具名} 需要发起者（exec.agent 缺失）`)
      const session = agent.session
      const 态 = 取态(session)
      const turn = 态.turn
      const 簿 = 取簿(态, turn)
      const 工作区 = session.header?.cwd
      const 账簿 = [...簿.files.values()]

      // 对账规则全在 纯函数.mjs 的 校验申报 里（能脱离宿主自测）。打回即 throw：
      // 工具失败不会置 inspected，关轮把关还会再 steer 一次。
      const 校验 = 校验申报(args.decision, args.inventory, 账簿, 配置, 工作区)
      if (校验.错误 !== undefined) throw new Error(校验.错误)

      const 已收 = new Set()
      const 过闸 = []
      const 拒绝 = []
      for (const 项 of 校验.抽调) {
        const 判 = 审一项(项.规范路径, 簿.files, 工作区, 配置, 已收)
        if (判.ok === true) 过闸.push(判)
        else 拒绝.push({ path: 判.path, reason: 判.reason })
      }

      const 保留 = 校验.保留

      let 回收结果 = []
      let 回收失败理由
      try {
        回收结果 = await 送回收站(过闸.map(项 => 项.path), 配置, exec.signal)
      } catch (错误) {
        回收失败理由 = String(错误?.message ?? 错误)
        记警告(`回收站调用失败：${回收失败理由}`)
      }

      const 回收表 = new Map(回收结果.map(项 => [项.path, 项]))
      const 已回 = []
      for (const 项 of 过闸) {
        const 环 = 回收表.get(项.path)
        const 条目 = { path: 项.path, recycled: 环?.ok === true, verified: 项.verified === true }
        if (环?.error !== undefined) 条目.error = String(环.error)
        已回.push(条目)
        if (条目.recycled !== true) {
          拒绝.push({ path: 项.path, reason: 环?.error === undefined ? 'recycle-unavailable' : `recycle-${环.error}` })
        }
      }

      // 走完这一趟就算检视过：哪怕有项被拒，检视这个动作本身发生了。
      簿.inspected = true

      const 结果 = {
        turn,
        decision: String(args.decision),
        ledger: 账簿.length,
        swept: 已回,
        kept: 保留,
        rejected: 拒绝.filter(项 => 项.reason !== 'duplicate'),
      }
      if (typeof args.note === 'string' && args.note !== '') 结果.note = args.note
      return 结果
    },
  })

  ctx.tools.register(工具)

  // ── 提示词：一句话告诉模型有这个闸（省得每轮都靠 steer 才想起来）──
  if (配置.policySection && ctx.systemPrompt !== undefined) {
    try {
      ctx.systemPrompt.section({
        name: 'round-sweep:policy',
        order: 2950,
        text:
          `[回合清理] 本轮用过工具、准备汇报时，先调用 \`${工具名}\` 申报本轮产物：还要用的写 keep，`
          + '探针脚本/临时 dump/过期草稿写 junk（由它送进回收站，不要自己删）。账簿里有的路径不能漏报；'
          + '清理完之后如果又写了文件，下一轮再检视。',
      })
    } catch (错误) {
      记警告(`提示词段落挂载失败：${String(错误?.message ?? 错误)}`)
    }
  }

  // ── 关轮把关：没检视就 steer 一条，把回合再推一步 ────────────────────
  ctx.on('agent/turn-stopping', ({ agent, turn }) => {
    try {
      const session = agent?.session
      if (session === undefined) return
      const 簿 = 会话.get(session.id)?.账簿.get(turn)
      if (簿 === undefined) return
      // 本轮开轮早于插件装载：这一轮的工具清单里没有 round_cleanup，放过。
      if (簿.开轮时刻 === undefined || 簿.开轮时刻 < 装载时刻) return
      // 本轮根本没用过工具：没有"一项工作"可言，放行。
      if (配置.skipTurnsWithoutTools && 簿.toolCalls === 0) return
      if (簿.inspected === true) return
      if (簿.steers >= 配置.maxSteersPerTurn) {
        记警告(`第 ${turn} 轮已补 steer ${簿.steers} 次仍未检视，放行关轮（闸不能把会话钉死）`)
        return
      }
      agent.steer(createUserMessage({
        content: [{ type: 'text', text: 检视指令(工具名, [...簿.files.values()], turn) }],
        source: { kind: 'round-sweep', form: 'instructions' },
      }))
      簿.steers += 1
    } catch (错误) {
      记警告(`关轮把关失败：${String(错误?.message ?? 错误)}`)
    }
  })
}
