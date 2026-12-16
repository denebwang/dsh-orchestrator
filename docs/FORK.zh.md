# dsh-orchestrator Fork 说明

本仓库是基于上游 [`SShiRkiT/dsh-orchestrator`](https://github.com/SShiRkiT/dsh-orchestrator) `1.2.3`（提交 `4b6c21a`）的本地功能 Fork，包版本 `1.2.4-fork.1`，包名保持 `@sshirkit/dsh-orchestrator`，以便直接替换个人 profile 中安装的上游包。它不是上游官方发布，也未发布到 npm。

## 新增功能

### 1. 命名路由预设与一键切换

一个路由预设保存整套「适用情形 → 子代理模型 / 思考强度 / Agent Preset」映射，适合为同一组情形预先准备多条线路，例如「日常主力」「国产备用」「额度耗尽应急」。

- 摘要区和路由工作台都提供预设下拉框；选择后立即保存并切换到该预设的整套映射。下一次委派生效。
- 摘要区与工作台左栏的「新建预设」复制当前预设的整套已配置映射并切换到新预设；名称可在工作台左栏直接编辑，回车或失焦提交。
- 可继续复制预设或删除当前预设。删除需在同一按钮上再次点击「确认删除」；至少保留一个预设。
- 上限：24 个预设，每个预设最多 64 条情形路由。预设 `id` 在库内必须唯一；名称去除首尾空白并限制 1–64 字符。
- 预设库属于现有设置作用域：
  - 默认是全局配置，跨工作区共享；
  - 开启「仅当前会话」后保存完整会话快照，全局修改不影响该会话；清除会话快照后恢复继承最新的全局库和活动预设；
  - 全局或会话切换都是原子写入：`scenarioRoutingPresets`、`scenarioRoutingActivePreset`、以及生效的 `scenarioRoutingEntries` 一并保存。
- 兼容旧配置：没有命名预设时继续使用原来的 `scenarioRoutingEntries` 平面表。活动 `id` 缺失、无效或预设库为空/损坏时也回退到平面表。坏的单个预设会被跳过，不影响其余合法预设。

相关配置：

| 字段 | 默认 | 含义 |
| --- | --- | --- |
| `scenarioRoutingPresets` | `[]` | `{ id, name, entries }[]`，每个 `entries` 的字段与原平面表相同 |
| `scenarioRoutingActivePreset` | `""` | 当前预设 `id`；空字符串表示使用旧平面表 |
| `scenarioRoutingEntries` | `[]` | 旧平面表，也是兼容回退；界面切到命名预设后仍保存当前生效映射 |

发给主代理的情形路由提示词只包含当前生效预设；未选中的其它预设不会进入提示词。

### 2. 调度模式按会话手动开启

- `enabled` 的 schema 默认值从 `true` 改为 `false`。新会话默认关闭调度模式。
- 对话栏「调度模式」面板的开关改为「在本会话启用调度模式」，是当前根会话的独立选择：
  - 点击只调用会话级 Remote `setDispatch(rootSessionId, enabled, expectedRevision)`，不再写插件全局字段；
  - 开启/关闭互不影响其他根会话；同一根会话派发的子代理跟随根会话的有效状态；
  - 开关状态与「仅当前会话」的设置快照分开存储。开启「仅当前会话」不会自动开启调度模式，清除快照只会丢弃可同步设置（如白名单、情形路由、巡检等），不会重置当前会话的调度开关；
  - 全局插件详情页移除全局调度开关，改为说明文字。其它设置（默认子代理路由、Agent Preset、复用、巡检、白名单及新增的路由预设）保持原有全局同步和会话快照逻辑。
- 旧版兼容：
  - `Config.enabled` 仅为旧配置可读保留，默认 `false`，**完全不参与生效判定**；即使手工设为 `true`，也不会开启任何新会话或运行中的会话。界面不提供也不写入它。
  - 旧会话快照中的 `enabled` 字段会被忽略；没有 `dispatchEnabled` 的旧记录及新会话一律默认关闭，不会因为快照里曾复制过 `enabled: true` 而自动开启。保存其它设置也不会打开调度模式，只会把该会话的 `dispatchEnabled` 记为 `false`（若此前已有本地选择则保留原值）。

## 持久化格式

会话工具表记录新增可选顶层布尔字段 `dispatchEnabled`；`config` 继续保持原设置补丁格式。旧的四字段记录无需迁移即可读取。`clear` 在存在 `dispatchEnabled` 时写回仅含 `{}` 配置的最小记录以保留调度选择。对旧客户端保留 `setConfig({ enabled: boolean })` 简写为 `setDispatch`；带其它设置字段的快照会忽略其中携带的 `enabled`。

会话 Remote 新增方法：

```text
orchestratorSession/setDispatch(sessionId, enabled: boolean, expectedRevision) -> SessionToolsState
```

返回结构未新增字段：`state.enabled` 仍表示「仅当前会话」快照是否启用，`state.config.enabled` 表示该会话生效的调度模式。

## 验证

本 Fork 的测试在仓库根目录运行（使用 Node.js >= 22）。本机 Node 二进制可显式指定：

```powershell
$node = 'C:\Users\Deneb\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
$files = Get-ChildItem test -File | ForEach-Object FullName
& $node --test @files
```

新增覆盖位于 `test/fork-features.test.mjs` 和 `test/client.test.mjs` 的路由预设 / 会话调度用例；原有回归测试随行为变更同步调整。

部分旧的插件装配回归用例通过 `setSessionDispatchResolverForTests(ctx, resolver)` 显式模拟历史上的「默认已开启」夹具；它只登记在测试的伪 ctx 上，生产插件代码从不调用。`test/fork-features.test.mjs`、`test/session-allowed-tools.test.mjs` 和 Phase 1 的纯默认回归用例直接走真实的按会话判定，覆盖旧全局 `enabled: true` 不得开启任何会话。

## 上游归属

上游作者与版权见 `LICENSE`、`package.json` 和原 README。本 Fork 只添加上述本地功能；未修改上游的模型、子代理、Worktree、巡检等核心执行逻辑。
