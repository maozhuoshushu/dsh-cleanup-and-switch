# dsh-subagent-model-switch

给 DeepSeek Harness 的子代理做「不新开代理就能热切模型」。

普通会话切模型 = 往 Session 追加 `model/selection`；子代理会话被 subagent 路由独占
（`session/agent-busy`），所以本插件直接对驻留 Agent 调 `agent.model.select(...)`，
切换落在那一次会话日志上，下一次模型请求生效。

## 安装

Host 侧零依赖纯 ESM，无构建步骤：

```
plugin_manager  action: install_bundle  target: <本包绝对路径>
```

## 用法

```
switch_subagent_model  agent: reviewer
switch_subagent_model  agent: reviewer  provider: your-provider  model: auto/deepseek-v4.1-flash
switch_subagent_model  agent: reviewer  provider: your-provider  model: <id>  reasoning_effort: max
switch_subagent_model  agent: reviewer  provider: your-provider          # 列该 provider 的模型
switch_subagent_model  agent: reviewer                            # 读当前路由
```

## 拒绝的情形

| 情形 | 结果 |
| --- | --- |
| 目标不是子代理（普通会话根） | 拒绝，提示改用模型选择器 |
| 目标子代理已冷态（无活 Agent） | 拒绝，提示先 `send_message` 唤醒同一会话 |
| provider 未注册 / model 不存在 / effort 不支持 | `resolveCallConfig` 预检失败，会话未改动 |
| 命中 `config.allowedModels` 白名单之外 | 拒绝并列出允许的路由 |

## 文件

- `lib/index.js` — 全部逻辑（一个工具，约 200 行）
- `cordis.patch.yml` — 注册条目
- `locale/{en,zh}.json` — 插件管理页标题/描述/详情指向
- `detail/DETAIL.md` — 插件管理页详情正文
