# dsh-orchestrator Fork 说明（上游 v2.0.0）

本仓库是上游 [`SShiRkiT/dsh-orchestrator`](https://github.com/SShiRkiT/dsh-orchestrator) `2.0.0`（tag `v2.0.0`，提交 `34f9bb6`）的个人功能 Fork，基于上游主线 `59da2bd` 适配，包版本 `2.0.0-fork.2`。包名仍为 `@sshirkit/dsh-orchestrator`，用于直接替换个人 profile 中安装的插件；它不是上游官方发布，未发布到 npm。

上游 v2 的逐行情形开关、备用路由、重试/回退、Worktree 复用与释放、原生会话状态等核心执行逻辑全部保留。Fork 只维护两类本地功能：**命名路由预设**和**按会话手动开启的调度模式**。

## 设计调整：只重做界面，不重做持久化

上游 v2 的工作台已经是两栏布局：左栏用于结构导航、逐行开关和添加行，右栏编辑当前情形。v1 Fork 把预设面板另塞进左栏，会挤压情形列表，并让「内置模板」与「用户命名预设」看起来像同一级。此次适配因此：

- **保留** v1 验证过的数据模型：每个命名预设保存一张完整情形表；切换预设一次写入预设库、活动 id 与生效表；失败则恢复已确认状态。
- **重做**界面：摘要区只放一个紧凑的快速切换下拉框；工作台在标题与原有两栏之间增加一条可换行的横向工具栏，不再占用任何一栏。
- 命名操作变得明确：改名是输入后按回车或点「保存名称」，失焦不会偷偷保存；新建是行内表单，输入名称并点「创建并切换」后才复制并写入；删除保持两次点击确认，且至少保留一个预设。
- 预设切换会同时切换完整情形表与**该预设保存的默认回退模型列表**；不改变当前会话的调度开关、默认 Worker 路由、重试设置、Worktree 默认值，也不改变回退功能的启用开关与触发方式。

## 1. 命名路由预设

每个预设保存完整的 v2 情形条目：

```js
{
  id: 'preset-1',
  name: '额度耗尽备用',
  entries: [
    {
      scenario: '代码审查',
      provider: 'provider',
      model: 'backup-model',
      reasoningEffort: 'high',
      agentPreset: 'reviewer',
      enabled: true,
      fallbackRoutes: [{ provider: 'provider', model: 'fallback-model' }],
    },
  ],
  // 默认回退链：主代理或继承默认回退的情形在默认模型失败后依次尝试这些模型
  defaultFallbackRoutes: [
    { provider: 'provider', model: 'default-fallback', reasoningEffort: 'low' },
  ],
}
```

因此切换预设时，额度耗尽备用中的 `enabled: false` 行、显式 `fallbackRoutes: []`（不走回退）和缺失的 `fallbackRoutes`（继承全局默认回退）都与主路由一起保留，不会被压平成旧版只有 provider / model 的表。上限仍为 24 个预设、每个预设最多 64 条情形；`id` 库内唯一，名称去除首尾空白后 1–64 字符。

- 摘要区与工作台使用同一个完整库。工作台里的名称编辑、复制、删除和切换都作用于当前设置作用域。
- 默认作用域是全局配置，跨工作区共享。开启「仅当前会话」后，保存的是当前会话独立的完整库与活动预设；全局库变化不会重写这个冻结副本。清除会话设置快照会恢复继承最新的全局库，但保留当前会话的调度选择。
- 旧配置没有命名预设时继续使用平面 `scenarioRoutingEntries`。活动 id 缺失、未知或库为空时回退到该平面表；持久化中损坏或重复的单个预设被跳过，不影响合法项。严格 Remote 入参则拒绝坏项，不静默改库。
- 旧条目如果没有 v2 的 `enabled` 字段，在读取所属作用域时按该作用域的旧摘要 `scenarioRoutingEnabled` **一次性物化**为明确的布尔值，之后保存和切换都保留显式值。这样旧版关闭的配置不会因新行默认值或当前 `enabled` 默认 off 而被意外启用或整体停用。
- 生效摘要由活动表的逐行开关计算，而不是照抄平面旧摘要。发给主代理的提示词只包含活动表中启用且当前允许调度的行；其它预设和禁用行不会进入提示词。
- 每个预设还拥有自己的有序 `defaultFallbackRoutes`。工作台「默认回退路由」编辑器显示并修改当前活动预设的列表；切换、新建、改名、删除或编辑该列表时，`workerFallbackRoutes`、`scenarioRoutingPresets` 与 `scenarioRoutingActivePreset` 一起原子保存。情形级的自定义回退链仍独立；选择「跟随默认」的情形会使用当前活动预设的默认回退模型。新建预设复制当前预设的默认回退链，其它预设的列表不受编辑影响。
- `workerFallbackEnabled` 与 `workerFallbackMode` 仍是设置作用域级的共享开关（是否允许回退、仅主代理受控还是异常自动回退），不随预设切换。只切换回退模型列表，不偷偷打开回退或改变触发策略。
- 旧 Fork 写入的预设若没有 `defaultFallbackRoutes`，在规范化时继承所属作用域当前的 `workerFallbackRoutes`；显式 `[]` 保留为「没有默认回退模型」。旧配置文件中的预设会在下次保存时物化为独立列表。活动 id 为空或未知时沿用平面的 `workerFallbackRoutes`。没有命名预设的旧平面路由只修改平面列表，不会因编辑默认回退而凭空创建命名预设库。
- 会话冻结与清除同样覆盖默认回退列表：全局预设及其回退模型更新不会改写冻结的会话副本；清除会话设置后恢复继承最新的全局活动预设及其默认回退列表。

相关字段：

| 字段 | 默认 | 含义 |
| --- | --- | --- |
| `scenarioRoutingPresets` | `[]` | `{ id, name, entries, defaultFallbackRoutes? }[]`；条目的字段与 v2 单行相同，规范化后每个预设都有独立的默认回退列表 |
| `scenarioRoutingActivePreset` | `""` | 活动预设 id；空或未知时使用平面表 |
| `scenarioRoutingEntries` | `[]` | 兼容平面表及回退；切换命名预设时也写入当前生效的完整行 |
| `scenarioRoutingEnabled` | `false` | 上游兼容摘要；读取旧条目时作为继承值，并随实际生效表汇总 |
| `workerFallbackRoutes` | `[]` | 有效默认回退模型列表；有活动预设时来自该预设的 `defaultFallbackRoutes`，否则使用平面值 |
| `workerFallbackEnabled` / `workerFallbackMode` | `false` / `manual` | 作用域共享的回退启用开关与触发方式，不随预设切换 |

## 2. 调度模式按会话手动开启

- 新会话默认关闭调度模式。`enabled` 配置项保留为已弃用的全局兼容字段，schema 默认 `false`；生产代码**完全不读取它来决定是否调度**。即使旧 profile 或手工配置把它设为 `true`，也不会开启任何会话。全局插件详情页不渲染这个开关。
- 对话栏「调度模式」开关只调用会话级 Remote `setDispatch(sessionId, enabled, expectedRevision)`，只影响当前根会话；同一根会话派发的子代理跟随根。其它根会话保持各自选择，新会话默认 off。
- 调度开关与设置快照分开：开启「仅当前会话」不会自动开启调度；保存其它字段只把当前选择冻结为 `dispatchEnabled`。清除设置快照只移除可同步的设置字段，若存在本地调度记录，则留下 `{ config: {}, dispatchEnabled, revision, updatedAt }` 最小记录，因此调度开关不被清除。
- 旧会话记录没有 `dispatchEnabled` 时默认 off；旧快照里复制过的 `enabled: true` 被忽略。对旧客户端保留 `setConfig({ enabled: boolean })` 简写为调度写入；带其它字段的完整快照会剥离其中的 `enabled` 并保持当前调度值。写失败或取消时仍保留上次确认值并返回错误，界面只在开关旁显示本次调度错误，不污染白名单错误区。
- Remote 新增 `orchestratorSession/setDispatch`；`state.enabled` 仍表示「仅当前会话快照是否激活」，`state.config.enabled` 才表示当前会话实际调度开关。

## 验证与上游归属

`test/fork-features.test.mjs` 覆盖预设严格格式、默认回退模型的校验/继承/切换/会话冻结、v2 逐行字段保留、摘要与提示词、全局/会话清除、调度默认 off、CAS 与 Remote 接口；`test/client.test.mjs` 增加工作台工具栏、默认回退编辑器随预设切换与失败回滚、明确改名、行内创建、两次点击删除、快速切换、调度错误隔离和全局快照测试。其余上游回归仅在行为刻意改变处更新预期：旧装配夹具通过测试专用的 `setSessionDispatchResolverForTests` 显式模拟历史默认开启，新默认测试不注册它。

在仓库根目录使用 Node.js >= 22 运行 `npm test`（实际为 `node --test`）。完整测试套件在当前本机 Node 版本会跳过两个仅原生测试运行器提供的用例，其余全部应通过。部分视觉细节只能由真实 Web GUI 验证，自动化客户端测试覆盖的是组件树与状态流，不声称完成过截图验收。

上游作者、版权与核心设计见 `LICENSE`、`package.json` 和原 README。本 Fork 不改变上游的模型、委派、Worktree、监管等核心执行路径。
