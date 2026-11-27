# 子代理模型热切换

普通会话切模型是往该 Session 追加一条 `model/selection` 事件：下一次 preStep 的
`model.current()` 读到新路由，Agent 不重建、会话不重开。本插件把同一件事搬到子代理身上，
因为子代理会话由 subagent 路由独占，`session.selectModel` 会被
`session/agent-busy` 挡回来，所以插件直接取活 Agent 的 `model.select(...)`。

## 装上之后有什么

一个 Host 工具 `switch_subagent_model`（名字可在 config 里改）。

| 参数 | 作用 |
| --- | --- |
| `agent` | 必填。`list_agents` 里的子代理名，或它的会话 id |
| `provider` + `model` | 一起传 ⇒ 切到该精确路由 |
| 只传 `provider` | 列出该 provider 的模型 id |
| 两个都不传 | 读该子代理当前路由，并列出已注册 provider |
| `reasoning_effort` | 可选。不传即跟随新路由默认档，不沿用旧档 |

切换前会先跑 `ctx.llm.resolveCallConfig(...)` 预检：provider 未注册、model 不存在、
effort 不被该模型支持，都会在改动会话之前直接报错，不会留下切了一半的状态。

切换后（`config.notice: true`，默认开）会往子代理会话注入一条与宿主同款的
`[model changed: ...]` 提示，客户端按既有形式折叠显示。

## 边界

- **只认子代理**。普通会话根（`session.header.origin !== 'subagent'`）会被拒，并提示用模型选择器。
- **只认活着的**。子代理冷态时没有 Agent 对象，路由无处可写；工具会明确告诉调用方
  先用 `send_message` 把它叫醒（同一个会话续跑，不新建代理），再重试。
- **生效时机**是它下一次模型请求，不是当前已经在跑的这一步。宿主语义如此：preStep 开头
  就已经把 selection 快照进这一步了。
- **不写全局默认**。普通会话切完会顺手存一次 `agentDefaultModel`，这里是子代理个案，
  不落全局。

## 配置

```yaml
- insert:
    - id: dsh-subagent-model-switch
      name: 'dsh-subagent-model-switch'
      config:
        toolName: switch_subagent_model      # 换名可避开同类插件冲突
        notice: true                          # 切换后注入 model changed 提示
        allowedModels:                        # 非空即白名单，留空不设限
          - { provider: your-provider, model: auto/deepseek-v4.1-flash }
```

`allowedModels` 只是给部署方加一道闸，跟宿主的
`subagentModelSelection.allowedModels` 是两套独立设置，互不覆盖。

## 与托管宿主设置的关系

宿主那套 `subagentModelSelection` 管的是**新开子代理时**能不能指定路由；本插件管的是
**已有子代理中途换路由**。两件事只是价值观一致，没有代码耦合。
