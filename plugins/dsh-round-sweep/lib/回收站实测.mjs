/**
 * 回收站实测：真的把一个临时文件送进回收站，再核对它真的不见了。
 * 只动自己在系统临时目录里新建的文件，不碰工作区任何东西。
 * 用法：node lib/回收站实测.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { 默认配置, 送回收站 } from './纯函数.mjs'

const 目录 = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-round-sweep-e2e-'))
const 甲 = path.join(目录, '探针甲.txt')
const 乙 = path.join(目录, '探针乙 中文名.txt')
fs.writeFileSync(甲, 'probe-a', 'utf8')
fs.writeFileSync(乙, 'probe-b', 'utf8')

const 结果 = await 送回收站([甲, 乙], 默认配置, undefined)

const 行 = []
for (const 项 of 结果) 行.push(`${path.basename(项.path)} -> recycled=${项.ok}${项.error === undefined ? '' : ` error=${项.error}`}`)

const 甲还在 = fs.existsSync(甲)
const 乙还在 = fs.existsSync(乙)
const 通过 = 结果.every(项 => 项.ok === true) && !甲还在 && !乙还在

// 工作区里若还有别的东西，只能自清这个临时目录。
try { fs.rmSync(目录, { recursive: true, force: true }) } catch { /* 目录已空或已被清 */ }

process.stdout.write(行.join('\n') + '\n')
process.stdout.write(`still-exists: 甲=${甲还在} 乙=${乙还在}\n`)
process.stdout.write(通过 ? '回收站实测通过\n' : '回收站实测失败\n')
if (!通过) process.exitCode = 1
