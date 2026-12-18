# ONP 0.2 使用手册

从[安装与快速开始](../README.md#安装)进入。本文按操作场景说明独立 CLI、终端面板和 OMP 会话。可用 `onp --help` 或 `onp 子命令 --help` 查询安装版本的参数。

| 操作 | 入口 |
| --- | --- |
| 维护工程图、分配任务、查看经验 | [项目编排](#项目编排) |
| 授权角色拆分任务 | [自动建图](#从项目目标生成初始任务图) |
| 并行执行、暂停和恢复 | [并行计划](#批量建任务与并行派发) · [接管与恢复](#派发人工接管与恢复) |
| 验证候选、发布 Stable、导出代码 | [验收与交付](#验收与交付) |
| 操作面板、启动会话、统计用量 | [面板](#omp-控制面板) · [会话](#omp-会话与观测) · [数据与隐私](#数据与隐私) |
| 更新旧版项目 | [迁移](#从旧版迁移) |

## 项目编排

也可以直接用 CLI 在目标项目根目录建项和编排。已有 Git 项目使用当前 HEAD 建立 Integration，未提交改动留在用户目录。空目录也可以先规划，在自己完成首次提交之后运行 `onp baseline`。开始执行前确认所需源码已经进入基线。工作树使用 Git 中的版本，根目录草稿不会自动合入。

下面的手工建图示例使用一个包含 `server/orders.ts` 和 `app/retry.ts` 的订单项目。自动建图是独立流程，要求项目尚无任务。后续示例中的修订号、任务和检查命令请按实际项目替换。

```sh
onp init '弱网重试和应用重启后，同一订单只创建一次'
onp node order.create '按用户和操作标识去重' --domain api --file server/orders.ts
onp node order.retry '持久化并重用操作标识' --domain client --uses order.create --file app/retry.ts
onp contract idempotency '同一用户和标识返回同一订单' --node order.create
onp flow retry --step 'order.retry order.create 请求携带标识' --step 'order.create order.retry 返回已有订单'
onp task server '实现去重' --owner api --node order.create --scope server --accept '并发重试只有一条订单' --seconds 900
onp task mobile '实现重试' --owner client --node order.retry --scope app --accept '重启复用标识' --seconds 600
onp budget --seconds 2400 --slots 2
onp ready
onp context mobile
```

- `onp graph components` 展示业务依赖与契约。`graph tasks` 展示前置任务，`graph files` 展示静态导入，`graph sequence` 展示显式业务消息，未定义消息时展示编排事件。`graph state` 从任务历史生成状态转换。上述输出可用于 Mermaid。`graph json` 适合程序读取。可以加 `--domain client` 取子图，或用 `--integration` 对照集成源码。
- `node --uses` 表示运行时依赖，允许成环。需要等服务端集成后才能生成客户端类型时，用 `onp depends mobile server` 设置前置任务。`onp depends mobile` 清空前置。开发依赖必须无环。`ready` 按剩余关键路径从长到短排序。`status` 列出阻塞原因。
- Rust、TS/TSX、JS/JSX 使用整行 `// @onp order.create`，Python 使用 `# @onp order.create`。`onp scan` 重建索引并标记受影响的工作，`onp verify` 只核查当前源码与标记。`onp find create` 查符号，`onp impact order.create` 反查消费者和下游任务。相对导入与 Rust 外部模块只提供静态线索，`inferred` 单列推断。没有覆盖完整语言解析、别名或动态调用。
- 重发 `contract` 产生新版本。`onp goal '新目标原文'` 修订整个目标。`onp decide persist '跨重启保存' --author client --reason '响应可能丢失' --node order.retry` 会阻塞受影响任务。`onp seen persist 1` 记录已阅，`onp approve persist 1 user` 单独批准指定版本。`onp history` 查修订和交付，后接 ID 查任务、契约、决定、经验或消息流。

### 给代理的短查询

`onp brief --limit 3` 按关键路径排列各组任务，`actions` 给出所列任务的负责人、建议动作和阻塞原因。可用 `--domain client` 限定领域。`pending_decisions` 给出待决版本，`release_candidate` 只表示全项目任务与决定满足交付前提，仍需授权和实际验收。简报不领取任务。

| 需要的信息 | 命令 |
| --- | --- |
| 当前工作、契约、文件入口和验收条件 | `onp context mobile` |
| 单项调度建议与关键路径 | `onp context mobile --role director` |
| 领域任务详情、依赖和调度建议 | `onp context mobile --role lead` |
| 架构节点、消费者和受影响的任务 | `onp context mobile --role architect` |
| 独立验收所需的要求、已批准决定和提交版本 | `onp context mobile --role reviewer` |

`context` 默认使用 Worker 视图。`context`、`start` 和 `dispatch` 默认将任务卡限制为 16384 字节的紧凑 JSON，最多带 3 条经验。`--max-bytes` 调整字节上限，`--advice 0` 关闭建议。必要约束超限会报告所需字节数，派发不会占用工作树或预留时间。剩余空间优先保留上一轮交接，再选与任务节点直接关联的经验，同类优先最近记录。`experience_count` 表示去重后、限量前的数量。存在历史交接但放不下时，`previous_handoff` 为 `null`。可用 `onp context mobile --full` 查看不限量的完整卡。Reviewer 视图省略交接、经验和前任归因，角色参数只控制输出范围。

### 领域经验

```sh
onp experience retry-keys '重启后复用原操作标识' --author client-lead --evidence '回归用例 R3' --condition '客户端重试同一请求' --reconsider '重试协议或标识存储变化' --node order.retry
onp impact retry-keys
onp history retry-keys
```

经验只提供建议。记录时，ONP 从经验声明的节点沿 `uses` 查找全部依赖，保存相关契约的版本。上例中 `order.retry` 依赖 `order.create`，因此服务端的 `idempotency` 改版后，`onp context mobile` 会保留新契约并移除旧建议。新增或移除依赖导致适用契约集合变化时也会触发复核。

`onp brief --domain client --limit 3` 按经验声明节点的领域筛选 `experience_review`，最多列出 3 个 ID。`onp status` 列出全部待复核项。用 `onp find retry-keys` 查看状态，`onp impact retry-keys` 追踪受影响的任务。复核通过后，用同一 ID 和新证据重新记录。废弃时用 `onp retire retry-keys --by client-lead --reason '协议废弃'`。历史版本和退回原因均可查询。

### 批量建任务与并行派发

`onp batch tasks.json` 从文件读入任务，`onp batch -` 从标准输入读取同样的 JSON 数组。下面的例子复用前面的订单节点。`needs` 可以指向本批稍后声明的任务。重复 ID、缺失引用、依赖环或无效字段都会使整批取消。

```sh
onp batch - <<'JSON'
[
  {"id":"verify-order","goal":"联调重试","owner":"qa","nodes":["order.retry"],"scope":["tests"],"accept":"断线重试只有一张订单","needs":["api-case","app-case"]},
  {"id":"api-case","goal":"补服务端用例","owner":"api","nodes":["order.create"],"scope":["api-tests"],"accept":"重复请求返回同一订单","seconds":120},
  {"id":"app-case","goal":"补离线用例","owner":"client","nodes":["order.retry"],"scope":["app-tests"],"accept":"重启后标识不变","seconds":120}
]
JSON
onp plan --parallel 2
```

`plan` 按剩余关键路径从长到短选择任务，同分按 ID 排序。每次选择都扣除本批所需时间和槽位，跳过同批路径冲突或剩余预算不足的任务。`selected` 列出本批任务，`deferred` 解释填满槽位前跳过的就绪任务。其他阻塞原因见 `brief`。预览不占用资源。

获得派发授权后，使用相同的领域、并发数和预览返回的修订号执行 `onp dispatch --parallel 2 --if-revision 修订号`。两个命令都支持 `--domain client`。未指定领域时，已有的其他就绪任务也会参与选择。项目修订变化会使带修订号的派发停止，需重新预览。一次只执行一批，结果按计划顺序列出。`review` 代表待审，`blocked` 代表已报告阻塞，`failed` 需核查现场。任一项未交审时仍输出 JSON 并以非零状态退出。用 `onp recover` 核对未结算尝试。

`onp changes --since 12 --limit 20` 读取修订 12 之后的事件摘要。处理完一页后保存 `next`，`more` 为真时继续用 `next` 查询。`onp summary --since 12` 汇总这段时间的事件次数，同时列出当前任务、预算、最近验收和 Stable。省略 `--since` 时汇总全部历史。需要原始证据时再查 `history`。

### 从项目目标生成初始任务图

在已用 `onp init '目标原文'` 初始化、有 Git 基线且尚无任务的项目中运行。先用 `onp plan` 取得当前修订号。下面假设返回 12，允许的交付路径为 `server` 和 `app`。

```sh
onp design --if-revision 12 --scope server --scope app
onp graph json
onp brief
```

`design` 授权一次 Architect 设计、每个领域一次 Lead 拆分、一次 Director 协调。各角色使用独立的 OMP 会话，依次检查同一集成提交。Architect 给出节点和契约，Lead 只能为本领域节点安排任务，Director 可以追加依赖。Rust 核对写入范围、对象引用和任务依赖环，全部通过才一次写入工程图。已有节点可按原定义复用。默认最多 4 个领域、16 个任务，可用 `--max-domains` 和 `--max-tasks` 调整。`--model` 选择默认模型，`--architect-model` 可单独指定 Architect。

角色提出的产品选择保留为待批准决定，阻塞受影响的任务。用 `onp history 决定ID` 核对正文和版本。明确同意后用 `onp approve 决定ID 版本 批准人`，再预览新计划。管理调用会留下时间账目，即使建图失败也需要重新读取修订号。

### 从需求直接推进到交付

授权建图和交付时，可在 `orchestrate` 加 `--design` 和可重复的 `--scope`。已生成任务图的项目继续执行时省略这两项。

```sh
onp orchestrate --if-revision 12 --design --scope server --scope app \
  --parallel 2 --review-model "$REVIEW_MODEL" --max-rework 1 \
  --reviewer qa --environment local --release -- node verify.mjs
```

`--review-model` 在待审候选上启动独立 Reviewer，使用候选工作树、需求、适用契约和已批准决定。任务卡不含交接、经验或先前归因。Reviewer 的通过意见仍需经过命令验收。拒绝意见进入 `history` 和下一次任务卡的 `counterexample`。`--max-rework` 按每次编排、每项任务限制额外尝试次数，默认 0。额度用尽后任务暂停，核对反例后用 `resume` 恢复。命令失败或格式无效的意见会停止编排，不会触发自动重试。

每次管理或审查调用占一个项目槽位，默认预留 120 秒，`--role-seconds` 同时调整预留和期限。按实际时间累计，`status` 显示 `consultation_ms`。这些会话只开放源码读取和搜索工具，工具限制不提供系统级隔离。若监督进程异常退出，先用 `onp recover` 核查 `state.consultation`，确认进程停止后用 `onp return-role 调用ID --stopped` 结算。

### 从任务图推进到交付

`orchestrate` 授权处理指定修订下的**全项目任务**，包括已有待审项和后续解锁的依赖。只授权一批或一个领域时使用 `dispatch`。下面假设 `plan` 返回修订号 42，项目的验收程序是 `node verify.mjs`。

```sh
onp plan --parallel 2
onp orchestrate --if-revision 42 --parallel 2 --reviewer qa --environment local --release -- node verify.mjs
```

先处理待审、已验收的候选，再选择一批可并行任务。每批全部交审后，按任务 ID 依次检查独立候选和合并版本。下游任务从新的集成提交启动。默认停在 Integration，显式指定 `--release` 才会对最终提交再次验收并更新 Stable。成功时返回本次 `summary`。`--model`、`--max-bytes`、`--advice` 适用于每一批。

检查程序在独立工作树运行，可用 `ONP_CHECK_ACTION` 区分 `accept`、`merge`、`release` 和手工 `recheck`，`ONP_CHECK_TASK` 给出任务 ID，发布时为空。候选验收只应要求本任务的产物，完整集成验收可以检查所有任务。请使用可信的测试程序。验收者由调用者声明。需要额外的模型审查时显式指定 `--review-model`。

有未结算尝试时先核对 `onp recover`。任一 Worker 未交审、检查失败、执行期间出现本批之外的项目修订，或剩余任务全部受阻时停止。已通过的步骤保留。用 `onp summary --since 42` 定位停点，处理阻塞后重新 `plan` 并用新修订号继续。失效成果需显式 `recheck` 或 `reopen`。

### 任务变更与执行中的补充信息

`onp changes --task mobile --since 12` 只列出直接涉及 `mobile` 或在变更时将它列为受影响者的事件。`current` 给出当前动作和阻塞原因。事件先筛选再分页。没有更多匹配项时，`next` 前进到当前项目修订号。切换任务时应使用各自的游标。

从 `onp brief` 的 `actions.mobile.attempt` 取得本次尝试 ID 后，可以用 `onp notify mobile "$attempt" api.retry '重启测试已加入 tests/retry.ts'` 补充事实。主题以字母或数字开头，可含英文、数字、点、短横线和下划线，最多 64 字节。正文最多 1024 字节。相同主题和正文重复提交沿用原修订号。正文保存在项目历史中，勿写入密钥。暂停、接管、失效或已结束的尝试会拒收。

在工作树内用 `onp updates` 查询本次尝试的补充信息，支持 `--since` 和 `--limit`。每个主题只保留最新内容，按修订顺序分页。受管 Worker 每次已有模型请求最多附带 4 条新信息，无需额外唤醒。结果只确认写入，执行者可能已在最后一次请求中。补充信息不改变授权和验收要求。要停止工作请用 `pause` 或 `claim`。

### 派发、人工接管与恢复

`onp dispatch mobile --model 模型标识` 会在独立工作树启动一次 OMP Worker。省略任务 ID 时默认领取一个最高优先级的就绪任务。结束时按实际改动路径核对范围并提交待审候选。模型无需接触原项目目录。使用 `onp start mobile alice` 可改由指定执行者在返回的 `workspace` 中工作。手工模式用 `onp checkpoint mobile 尝试ID` 保存进度，用 `onp submit mobile 尝试ID` 交审。项目预算累计尝试从领取到结算的时间，包含手工等待。`--seconds` 同时决定估时和本次执行期限。

`onp pause mobile '需要确认重启语义'` 暂停，`onp resume mobile` 解除暂停。`onp claim mobile` 由用户接管。空闲时 `onp handback mobile` 交还。接管执行中的工作后，确认进程及外部操作已停止，再用 `onp handback mobile --stopped --complete` 交审当前工作树，省略 `--complete` 可回到待派发。原工作树保留。

`pause` 和 `claim` 先撤销交付权限，再等待本机 `dispatch` 启动的 OMP 主进程退出。3 秒内无法确认时命令报错，撤权仍有效。此时用 `onp recover` 核查现场，确认已停止后通过 `return --stopped` 或 `handback --stopped` 结算。手动 `start` 的工作树由操作者核查进程。已发出的请求、后台进程和外部操作需另行确认。

运行中断、超期或旧约束失效时，`onp recover` 列出活跃尝试、检查点、缺失对象和源码漂移。核清进程后用 `onp return mobile 尝试ID '原因' --stopped` 结算。暂停项需单独恢复。`start` 和 `dispatch` 可加 `--from-checkpoint` 在新尝试中取回已有检查点。用户持有权不会因沉默消失。

### 验收与交付

命令末尾的检查由调用者明确指定。替换为该项目实际可复现的验收命令。每次在独立的临时工作树运行，需要的依赖也应在该环境中可用。验收者名称、环境、命令行与结果会写入项目历史，请勿在参数里放密钥。

```sh
onp accept server --reviewer api-lead --environment local -- npm test -- orders
onp merge server --reviewer api-lead --environment local -- npm test -- orders
onp accept mobile --reviewer client-lead --environment local -- npm test -- retry
onp merge mobile --reviewer client-lead --environment local -- npm test -- retry
onp release --reviewer qa --environment local -- npm test
onp clean --stable --dry-run
onp clean --stable --to ../orders-delivery
```

`accept` 检查单项候选，`merge` 检查三方合并后的提交，`release` 要求全部任务已集成且仍有效，通过后才推进 Stable。`reject 任务ID '反例'` 退回待审项。`reopen 任务ID '原因'` 触发重做。契约变化后仍适用的已集成成果可以用 `recheck` 按 `accept` 的参数形式重新验收。失败或并发修订不会替换已有 Stable。

`onp clean` 默认从根目录导出，也可指定 `--integration` 或 `--stable`。目标必须是项目外的新目录。索引与导出跳过 `.git`、`.omp/onp`、忽略项、符号链接、`.env` 系列和常见构建目录。`--dry-run` 只列出将移除的独占标记行。交付前请在导出目录中检查文件清单与构建依赖。

### 当前边界

- `.omp/onp/project.json` 保存协作正文、源码索引、尝试、验收证据与版本。`.runtime/` 保存本机锁和工作树。Git 使用 `refs/onp/` 下的本地引用固定候选。CLI 不自动切换分支、推送或清理用户现场。迁移时须同时保留项目文件和受管 Git 引用，普通克隆不保证取回这些提交。
- 工作树与路径检查约束交审结果。拥有 Shell 权限的进程仍可访问外部资源。身份由操作者声明。暂停时会中断受管 OMP 主进程，其他进程及外部操作需核清。预算控制本地尝试预留，无法保证上游请求数或账单上限。
- 当前由人或 Director 显式授权编排。领域 IRC 决议同步、按模型分词和风险选择经验、隐藏验收集、无人值守授权和实时编辑监听仍属于目标规格。

## OMP 控制面板

用 `onp` 打开官方 OMP 的终端会话，输入 `/onp`。Director 和 Lead 可以打开面板。新项目可在面板输入目标并确认初始化。面板打开时每两秒读取一次项目变化，按 `r` 手动刷新，按 `q` 或 Esc 关闭。关闭面板后，当前会话中的后台编排继续运行。

| 按键 | 页面与操作 |
| --- | --- |
| `1` 任务 | 查看目标、范围、依赖、阻塞、尝试和检查结果。`c` 接管、`h` 交还、`p` 暂停、`u` 恢复、`n` 补充信息。`v` 按当前状态验收候选、合并或复验 |
| `2` 决定 | `m` 标为已阅，`b` 只标记当前页可见版本，`a` 单独批准所选版本。批准人记为 `user` |
| `3` 调度 | 设置模型、领域和并发，预览一批并确认派发，调整项目预算，或启动全项目编排。可选独立审查模型，审查拒绝时停止。Director 可从目标建图 |
| `4` 交付 | 查看集成与 Stable、最近事件、未结算尝试和源码变化。可登记基线、结算已停止的管理角色、验收并发布 Stable、导出集成版或 Stable |

用方向键或 `j`、`k` 选择，`Enter` 打开操作，`[`、`]` 滚动详情。模型、单批领域与并行上限只在本次面板内生效。预算与槽位是项目设置。全项目编排要求提供可信验收命令的 JSON 数组，例如 `["npm","test"]`，验收环境记为 `local`。

`onp panel` 可从 CLI 读取相同快照。`onp panel --since 42` 在修订未变时只返回修订号。面板用 `onp --at-revision 42 claim mobile` 这样的命令防止旧画面覆盖新状态。`onp seen-batch format:1 retry:2` 一次标记多项已阅，版本不匹配时整批拒绝。已阅与批准独立记录。

## OMP 会话与观测

`onp` 和 `onp run` 都进入 Director 对话。`onp` 将运行编号写到标准错误，模型输出仍由 OMP 提供。用 `run` 可传入启动参数或命令行需求。

```sh
onp run -- -p '找出这个项目的测试入口，只读分析'
onp run --observe
onp list
```

默认模式在主会话处理新需求时附加路由指引。`[ONP direct]` 表示自己执行，`[ONP prune]` 表示只保留必要环节，`[ONP full]` 表示需要跨域协调。标记由 Director 随首次回复给出，无需单独发送分类请求。严格的输出格式优先，未看到标记会记为 `unreported`。标记是模型声明，可结合子代理用量和实际验收判断它是否奏效。`--observe` 只采集事件，适合做对照。直接运行 `omp` 不启用 ONP。

如需手动建项，可在终端会话中输入 `/onp-init`，按提示填写项目目标，确认目录和目标后创建项目。取消或留空不会创建项目。也可以直接用 `/onp-init 目标原文` 初始化，非交互会话需使用这种写法。

使用 `/onp-brief`、`/onp-status`、`/onp-ready`、`/onp-graph tasks`、`/onp-context mobile`、`/onp-impact order.create` 和 `/onp-recover` 查询项目。`/onp-pause mobile 原因`、`/onp-resume mobile`、`/onp-claim mobile`、`/onp-handback mobile` 用于干预。项目正文可能随任务卡进入模型上下文。

`/onp-plan 2 client` 预览指定领域的并行计划，`/onp-changes 12 mobile` 查看任务增量，`/onp-notify 任务ID 尝试ID 主题 正文` 补充项目事实。这些命令直接调用 CLI。

Director 或 Lead 可用 `/onp-dispatch 42 2 client` 执行一次预览的批次，或用 `/onp-orchestrate 42 2 qa local --release ["node","verify.mjs"]` 推进全项目。两者均在后台运行，使用当前会话选择的模型。`/onp-wait` 等待本会话的编排结束，包含最后的验收。命令数组按 JSON 解析，保留空格和参数边界。

每批启动时显示 `task`、`attempt`、OMP 的 `agent` 和 `job`。`onp changes` 的 `bind` 事件保留对应关系。可以向运行中的 `agent://实际ID` 发送补充信息，每个发送者保留最新一条，按 `notify` 的限制在下次请求注入。取消具名作业会撤销对应尝试，旧请求无法暂停接任者。OMP 取消回执只表示宿主收到请求，需查看编排结果与 `recover` 确认外部进程和预留。宿主断开后监督进程停止继续派发，已有外部操作仍需核查。

使用 OMP RPC 的 `cancel_subagent` 和 `steer_subagent` 时，父会话需要保留会话文件。`--no-session` 下使用 `/onp-pause` 与 `/onp-notify`。RPC 取消还需检查 `data.cancelled`。

Director 可单独调用 `/onp-design 12 ["server","app"]`，也可使用下列组合命令。`design` 数组列出授权路径。当前会话模型用于默认角色和 Worker。`reviewModel` 填写本机配置的模型标识。

```text
/onp-orchestrate 12 2 qa local --release {"design":["server","app"],"reviewModel":"provider/model","maxRework":1,"command":["node","verify.mjs"]}
/onp-wait
```

### 代理怎样使用 ONP

`onp run` 默认启动 Director。用 `onp run --role lead` 可以开启领域负责人会话，也可以指定 `architect`、`worker` 或 `reviewer`。只有 Director 报告路由。OMP 子代理按定义名匹配角色，支持 `architect`、`lead`、`domain-lead`、`reviewer`、`security-reviewer` 以及带 `onp-` 前缀的名称。其他子代理默认获得 Worker 指引。角色匹配不会自动创建 OMP 代理定义，也不会授予额外权限。

公共 Skill 与当前角色的 Skill 随二进制分发，自动加入系统提示。`onp skill` 列出主题，`onp skill lead` 查看当前版本的完整指引。`onp skill graph` 按需提供工程图操作说明。用户也可以输入 `/onp-skill lead`。`--observe` 保持纯观测。

ONP 不向模型注册额外工具。扩展按当前代理的活动工具给出一句调用提示。OMP 19.7.0 的 `bash` 可直接执行 `onp brief --domain client --limit 3`。需要组合查询时，`eval` 可通过 Python 的 `sh('onp brief')` 或 JavaScript 的 `await sh('onp brief')` 取得结果，筛选 ID 后再取 `onp context 任务ID`。运行时以宿主实际提供的语言为准。两种工具都不可用时，由负责人提供必要输出。

在 `start` 或 `dispatch` 的工作树中，`onp brief` 显示当前尝试和剩余时间。`onp context` 和 `onp checkpoint` 自动定位本次尝试。重新获取任务卡时默认沿用派发时的字节和经验条数限制，显式参数仅调整本次查询。`onp handoff '改动、检查结果和风险'` 写入交接记录，`onp handoff --blocked '需要解决的问题'` 标记阻塞。受管 Worker 正常退出时若最后一条交接仍为阻塞，任务暂停并保留工作树。负责人从 `onp history 任务ID` 查看全部交接。旧尝试不能写回。工作树内的 CLI 限制不等于操作系统级隔离。

### 运行统计与反馈

建议每次启动对应一项可独立验收的需求。把 `onp list` 中的编号填入 `id`。确认结果后，选择 `pass`、`rework` 或 `fail`。返工后复验可以再写一条反馈。

```sh
id=你的运行编号
onp report "$id"
onp feedback "$id" rework '遗漏了重启后的验收场景'
onp feedback "$id" pass
onp export "$id" > "$id.json"
```

分享前请检查 JSON。做对照时附上任务规模、验收标准和实际返工原因，避免把交互等待算成模型耗时。进程退出与人工验收分别记录。

### 数据与隐私

- 记录目录是 `$XDG_STATE_HOME/onp/runs/`，未设置时使用 `~/.local/state/onp/runs/`。`events.jsonl` 按事件保留时间、匿名会话、角色、深度、模型和工具名、响应状态及用量。`feedback.jsonl` 包含自己填写的备注。运行事件不采集源码、提示词、回复正文、工具参数、工具结果或凭据。OMP 自身的历史记录与供应商日志由各自配置管理。
- `onp export 运行编号` 只输出结构化统计，保留相对时间、路由、每轮用量和验收结果。模型和会话改用运行内编号。备注、真实名称、运行编号和绝对时间留在本地。ONP 不上传日志。
- 主代理活跃时间累计完整的 `agent_start` 到 `agent_end` 区间，包含期间的工具和等待时间。进程总时间还包含交互空闲。未结束区间单列。请求钩子可能漏掉供应商探测或重试，不能用作硬限额。
- 已知总量按输入、缓存读取、缓存写入、输出相加。可能包含在输出中的推理量单列。全零用量按未知处理。有未知轮次时总数仅表示已知部分。token 数与账单金额分别看待。

## 从旧版迁移

旧版 `enh` 用户请先停止派发，保存工作树和运行记录。新命令名为 `onp`，版本号仍为 0.2.0。确认新命令可用后，可以用 `cargo uninstall enh` 移除旧安装。

- 已有项目请先备份 `.omp/enh/`，确认没有正在执行的任务，再将该目录迁至 `.omp/onp/`。如有受管工作树，在项目根目录使用 `git worktree repair` 并传入各工作树的新路径。将源码中独占注释行的 `@enh` 改为 `@onp`，运行 `onp scan` 和 `onp recover` 核对结果。旧的 `refs/enh/` 引用仍固定历史提交，请保留。
- 如需查看历史运行，把原状态目录下 `enh/runs/` 中的运行目录复制到 `onp/runs/`，保留运行编号，遇到同名目录先核对内容。状态目录取 `$XDG_STATE_HOME`，默认是 `~/.local/state`。
