/**
 * 纯函数自测：不碰宿主；只写一个临时文件验证「通过」分支，并立刻自己删掉，
 * 不经过插件的回收站路径。
 * 用法：node lib/自测.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  解析配置,
  规范路径,
  在工作区内,
  命中保护项,
  审一项,
  校验申报,
  检视指令,
  回收脚本,
  默认配置,
} from './纯函数.mjs'

// 1) 配置：坏项回落默认，不抛错
{
  const 配置 = 解析配置(undefined)
  assert.equal(配置.toolName, 'round_cleanup')
  assert.equal(配置.skipTurnsWithoutTools, true)
  assert.equal(配置.maxSteersPerTurn, 2)
}
{
  const 警告 = []
  const 配置 = 解析配置({ toolName: '  ', maxJunkPerCall: -3, protectedDirs: 'oops', enabled: false }, 文 => 警告.push(文))
  assert.equal(配置.toolName, 'round_cleanup', '空白工具名回落默认')
  assert.equal(配置.maxJunkPerCall, 默认配置.maxJunkPerCall, '负数回落默认')
  assert.deepEqual(配置.protectedDirs, 默认配置.protectedDirs, '非数组保持默认')
  assert.equal(配置.enabled, false)
  assert.ok(警告.length >= 3, '每个坏项都要报一次')
}
{
  const 配置 = 解析配置([], () => {})
  assert.equal(配置.toolName, 默认配置.toolName, '数组配置整体回落默认')
}

// 2) 路径：相对 / 绝对 / 缺省基准 / 爬出父目录
{
  const 根 = 'D:\\a\\b'
  assert.equal(规范路径('x.txt', 根), path.resolve(根, 'x.txt'))
  assert.equal(规范路径('D:\\y\\z.txt', 根), 'D:\\y\\z.txt')
  assert.equal(规范路径('  ', 根), undefined)
  assert.equal(规范路径(123, 根), undefined)
  assert.equal(
    规范路径('..\\..\\逃出去.txt', path.join(根, 'sub')),
    path.resolve(根, '..', '逃出去.txt'),
    '两层父目录要真的爬出去（相对路径不做安全清洗，边界由 在工作区内 把关）',
  )
}

// 3) 工作区边界
{
  const 根 = 'D:\\ws'
  assert.equal(在工作区内('D:\\ws\\a.txt', 根), true)
  assert.equal(在工作区内('D:\\ws', 根), false, '工作区自己不是产物')
  assert.equal(在工作区内('D:\\ws-other\\a.txt', 根), false, '同名前缀不能误判')
  assert.equal(在工作区内('D:\\ws\\..\\x.txt', 根), false, '爬出父目录')
  assert.equal(在工作区内('D:\\ws\\a.txt', ''), false, '没有工作区就不许删')
  assert.equal(在工作区内('rel\\a.txt', 根), false, '非绝对路径不认')
}

// 4) 保护项
{
  assert.equal(命中保护项('D:\\ws\\.git\\config', 'D:\\ws', 默认配置), 'protected-dir:.git')
  assert.equal(命中保护项('D:\\ws\\node_modules\\x.js', 'D:\\ws', 默认配置), 'protected-dir:node_modules')
  assert.equal(命中保护项('D:\\ws\\sub\\AGENTS.md', 'D:\\ws', 默认配置), 'protected-name:AGENTS.md')
  assert.equal(命中保护项('D:\\ws\\cordis.patch.yml', 'D:\\ws', 默认配置), 'protected-name:cordis.patch.yml')
  assert.equal(命中保护项('D:\\ws\\probe.ps1', 'D:\\ws', 默认配置), undefined)
}

// 5) 审一项：拒绝分支一个都不删
{
  const 工作区 = path.join(os.tmpdir(), 'dsh-round-sweep-自测工作区')
  const 账簿 = new Map()
  const 在外 = 审一项('C:\\Windows\\System32\\drivers\\etc\\hosts', 账簿, 工作区, 默认配置, new Set())
  assert.equal(在外.reason, 'outside-workspace')
  const 保护 = 审一项(path.join(工作区, '.git', 'config'), 账簿, 工作区, 默认配置, new Set())
  assert.equal(保护.reason, 'protected-dir:.git')
  const 不存在 = 审一项(path.join(工作区, '没这个.txt'), 账簿, 工作区, 默认配置, new Set())
  assert.equal(不存在.reason, 'not-found')
  const 空 = 审一项('', 账簿, 工作区, 默认配置, new Set())
  assert.equal(空.reason, 'invalid-path')
  const 重复 = 审一项(path.join(工作区, 'a.txt'), 账簿, 工作区, 默认配置, new Set([path.join(工作区, 'a.txt').toLowerCase()]))
  assert.equal(重复.reason, 'duplicate')
}

// 6) 审一项：通过分支（真实临时文件，测完自己删）
{
  const 工作区 = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-round-sweep-'))
  const 文件 = path.join(工作区, '探针.txt')
  fs.writeFileSync(文件, 'probe', 'utf8')
  try {
    const 账簿 = new Map([[文件.toLowerCase(), { path: 文件, op: 'write' }]])
    const 判 = 审一项(文件, 账簿, 工作区, 默认配置, new Set())
    assert.equal(判.ok, true)
    assert.equal(判.verified, true, '账簿里有的要标 verified')
    const 判2 = 审一项(文件, new Map(), 工作区, 默认配置, new Set())
    assert.equal(判2.ok, true)
    assert.equal(判2.verified, false, '账簿里没的照样能清，但不算 verified')
    const 重复 = 审一项(文件, 账簿, 工作区, 默认配置, new Set([文件.toLowerCase()]))
    assert.equal(重复.reason, 'duplicate')
  } finally {
    fs.rmSync(工作区, { recursive: true, force: true })
  }
}

// 7) 指令正文
{
  const 空 = 检视指令('round_cleanup', [], 7)
  assert.match(空, /round_cleanup/)
  assert.match(空, /第 7 轮/)
  assert.match(空, /没有文件工具写出的路径/)
  const 有 = 检视指令('round_cleanup', [{ path: 'D:\\ws\\probe.ps1', op: 'write' }], 8)
  assert.match(有, /D:\\ws\\probe\.ps1/)
  assert.match(有, /write/)
}

// 8) 回收站脚本：必须是回收站语义，不得出现永久删除
{
  assert.match(回收脚本, /SendToRecycleBin/)
  assert.match(回收脚本, /DeleteFile/)
  assert.match(回收脚本, /PSIsContainer/)
  assert.doesNotMatch(回收脚本, /Remove-Item/)
  assert.doesNotMatch(回收脚本, /DeleteDirectory/)
  assert.doesNotMatch(回收脚本, /cmd \/c del/)
}

// 9) 校验申报：漏检 / 漏报 / 决策不匹配 / 一次清太多 全部打回
{
  const 工作区 = path.join(os.tmpdir(), 'dsh-round-sweep-对账工作区')
  const 路径 = n => path.join(工作区, n)
  const 簿 = [{ path: 路径('a.txt'), op: 'write' }, { path: 路径('b.ps1'), op: 'write' }]

  // nothing 但账簿非空 → 打回，并把账簿列出来
  const 一 = 校验申报('nothing', undefined, 簿, 默认配置, 工作区)
  assert.ok(一.错误.includes('nothing'))
  assert.ok(一.错误.includes('b.ps1'), '打回文本要列出没表态的路径')

  // nothing 且账簿为空 → 合法
  const 二 = 校验申报('nothing', undefined, [], 默认配置, 工作区)
  assert.deepEqual(二.抽调, [])
  assert.deepEqual(二.保留, [])

  // nothing 却交了清单 → 自相矛盾
  const 三 = 校验申报('nothing', [{ path: 路径('a.txt'), verdict: 'keep' }], [], 默认配置, 工作区)
  assert.ok(三.错误.includes('却交了'))

  // 账簿非空但空清单 → 打回
  const 四 = 校验申报('keep-all', [], 簿, 默认配置, 工作区)
  assert.ok(四.错误.includes('清单是空的'))

  // 漏报一条 → 打回且只列漏的那条
  const 五 = 校验申报('keep-all', [{ path: 路径('a.txt'), verdict: 'keep' }], 簿, 默认配置, 工作区)
  assert.ok(五.错误.includes('1 条路径没表态'))
  assert.ok(五.错误.includes('b.ps1'))

  // 全部表态且全 keep → 通过
  const 六 = 校验申报('keep-all', [
    { path: 路径('a.txt'), verdict: 'keep' },
    { path: 路径('b.ps1'), verdict: 'keep' },
  ], 簿, 默认配置, 工作区)
  assert.equal(六.错误, undefined)
  assert.equal(六.保留.length, 2)

  // swept 却没有 junk → 打回；keep-all 却有 junk → 打回
  assert.ok(校验申报('swept', [{ path: 路径('a.txt'), verdict: 'keep' }], [], 默认配置, 工作区).错误.includes('没有 junk'))
  assert.ok(校验申报('keep-all', [{ path: 路径('a.txt'), verdict: 'junk' }], [], 默认配置, 工作区).错误.includes('既然有垃圾'))

  // 一次清太多 → 打回
  const 多 = Array.from({ length: 默认配置.maxJunkPerCall + 1 }, (_, i) => ({ path: 路径(`j${i}.tmp`), verdict: 'junk' }))
  assert.ok(校验申报('swept', 多, [], 默认配置, 工作区).错误.includes('一次最多清'))

  // 相对路径按工作区解析后照样算表态过
  const 七 = 校验申报('keep-all', [{ path: 'a.txt', verdict: 'keep' }, { path: 'b.ps1', verdict: 'keep' }], 簿, 默认配置, 工作区)
  assert.equal(七.错误, undefined, '相对路径要先解析再对账')

  // 脏清单项（null / 字符串）要被丢弃而不是崩
  const 八 = 校验申报('keep-all', [null, 'a.txt', { path: 路径('a.txt'), verdict: 'keep' }, { path: 路径('b.ps1'), verdict: 'keep' }], 簿, 默认配置, 工作区)
  assert.equal(八.错误, undefined)
}

process.stdout.write('dsh-round-sweep 自测通过（9 组）\n')
