# ONP 0.2 使用手册

从[安装与快速开始](../README.md#安装)进入。运行 `onp` 启动加载扩展的官方 OMP，在会话中输入 `/onp` 打开[工程面板](#omp-控制面板)。

在 OMP 会话中输入 `/onp help` 查看当前角色的子命令。下文 Shell 示例供宿主内的代理和扩展调用。项目、Skill 和运行记录命令需要活动的 ONP 宿主会话，外部终端请先运行 `onp`。

## 从图接手和复用工具

1. `onp route TASK` 从当前图返回目标、写范围、排除项、验收条件、依赖、契约、决策、阻塞、下一操作及资料。`command` 为参数数组，不是授权。查看 `action` 后再由有权限的角色处理。独立验收仍需操作员指定可信配方，不能从项目文本推断。无会话历史也可用这个入口。
2. 受管 Worker 在当前工作树省略任务 ID，使用 `onp route`。基线索引按 12 个文件一页提供定义位置，`--offset N` 翻页，`--symbol NAME` 按定义精确定位；`onp route --path FILE --line N` 读取工作树当前片段（从 1 开始，每次最多 80 行、8 KiB）。只允许任务范围、所用图节点文件及其直接索引导入。缺少路径时以阻塞交接请求补图，不转为全仓扫描。文件没有索引不表示不存在。
3. `onp finding '字段来源与条件' --node NODE --evidence 'path:line'` 标注可共享事实。重复的确定性操作加 `--kind automate`，说明输入、可替代的操作和产物。节点必须属于本次任务。正常交接和独立验收集成后，相关任务才能看到仍有效的事实及交付引用。它们是资料，不作为命令执行。不要写入密钥或私人判断。
4. 负责人先查 `onp tool list` 和图，决定是否值得维护。用一个独立节点表示一项数据能力，把脚本列入其 `files`，数据来源用 `uses` 指向，消费者 `uses` 该能力。在已有任务进入派发前，由操作员执行 `onp --at-revision REV tool reserve NODE BUILDER_TASK path/to/tool.py`。建设者必须负责该节点且范围覆盖脚本。其他任务不能再领取该路径，消费者等发布。模型只能提议。
5. 建设任务按常规独立验收、集成。操作员逐项核实代码、用途、依赖文件后，以新修订执行 `onp --at-revision REV tool publish NODE`。仅批准无副作用的确定性 Python 3 数据处理，不得将测试、构建或网络操作登记为数据工具。执行器使用 `/usr/bin/python3 -I -B`，工作目录只读映射声明的集成输入，无用户目录、宿主凭据和外部网络。无参数，标准输出一个 JSON 值（最多 8 KiB，限时 5 秒）。批准绑定脚本内容、解释器和图接口；接口变化须重新审查。结果仅描述集成输入，不代表未提交文件或候选已通过测试。
6. 正常派发自动选择工具。`route.tools` 显示预留、待复核、冷启动、复用或失败；用 `grant` 引用证据，不用再次执行。数据变化按新输入计算；失败和中断不自动重试。替换脚本须先以当前修订 `onp --at-revision REV tool retire NODE` 再重新占用、交付、批准。使用中的绑定先归还。`tool list` 的 `reuses` 按重复绑定的尝试计数，`saved_ms_estimate` 按首次执行时长估算，不代表实际节省的模型成本。

离线验收需要 `/usr` 之外的运行时时，受信操作员可在 `--` 前重复传入 `--runtime-bin /absolute/path/name`。只挂载单独的常规 ELF 文件到只读 `/runtime/name`，不带目录、配置或用户凭据。程序记录内容摘要；合并复用时须提供相同内容。该入口不向模型开放，不能代替工具批准。

## 本机 Web 工作台

在工程目录运行 `onp web`，打开终端打印的完整本机链接。使用支持 PTY 的 Bun 和支持 `omp collab link --view` 的官方 OMP；验证环境为 Linux、Bun 1.4.5、OMP 19.8.6 和 Chrome。无需 npm、外部中继或前端开发服务器。`onp web --webgl` 优先使用 WebGL2，不可用时 wterm 自动回到 DOM。`onp web -- --model 供应商/模型` 可给 Director 传入交互参数；保留当前目录、默认配置档和会话记录。

- **工程地图**：从节点查看依赖和反向引用，核对文件、契约、任务和领域负责人。未建项时可直接在 Director 里讨论，不会自动建项。
- **运行驾驶舱**：预算、任务和事件来自当前工程；Agent 名册和指导来自这次宿主。选择 Agent 打开原生转录，最多四个观察窗。关窗只结束 Guest；房间断开时收回观察窗。页面刷新不重启任务，重连回放每窗约 4 MiB 的近期终端帧，不是无限历史。切换标签页时仅最近连接的页面可操作。
- **指导**：核对身份、尝试和修订，按事实、纠正、提示、假设、约束、检查或风险提交，正文最多 2000 字符。指导不批准变更、不扩权、不触发新请求。已记录不表示已注入；已注入表示进入上下文，不表示模型采纳。正常结束前没有下一次上下文则记为未投递。运行目录 `guidance.jsonl` 本机保存正文和状态变化，界面显示最近 50 条指导，不计入工程修订。请勿填写凭据。原有 `onp notify` 仍用于写入工程历史。
- **退出**：关网页不停止 Director；在启动终端按 Ctrl+C 关闭服务或从 Director 正常退出。在途作业请先完成或按原流程停止，异常退出后核对 `recover`。不需要 Web 时照常运行 `onp`。

完整链接等同于操作 Director 终端的权限。只在本人可信设备和工程使用，勿转发端口、分享链接或截图。只读观察窗不等于隔离不同人的权限：每个 Guest 在独立临时目录复制整个房间，只展示所选 Agent 的原生转录。关窗后清理临时副本，异常强杀可能留下临时文件。不要把本机工作台部署成多人服务。

## 直接说需求

从遇到的问题讲起就可以。下面几句话可以在不同阶段单独说，用户无需记住任务编号、版本、模型名或命令格式。

| 你可以这样说 | Director 应当怎样处理 |
| --- | --- |
| “先聊聊断网后重复下单可能是什么原因。” | 只讨论和调查，不建项 |
| “就在这里解决重复下单，支付接口别动。先把分工理出来。” | 一起保存目标、边界和初始工程图。可以先规划，暂不调用其他角色或修改源码 |
| “还得考虑重启后重试。” | 在原图上核对影响，保留无关工作。只补充执行信息时，核对当前执行者再转达 |
| “同意刚才那个复用订单号的方案，先别开工。” | 核对提案内容和版本，只记录这项批准。存在多个匹配项或版本变动时先澄清 |
| “按刚才的分工做完，跑你找到的订单测试，先别发。” | 核对授权范围与可信验收命令，具备条件时推进到集成，保留现有 Stable |
| “上次做到哪了？” | 核对现有任务、暂停、接管和交付状态，说明下一步，由用户决定是否扩大授权 |

自然语言由当前 Director 模型理解。角色指引要求优先查证上下文，只询问真实的取舍和授权缺口。遇到歧义或需要额外开销时，可在原对话中回答。项目记录、已阅状态和编辑器里的草稿都不授予新权限。重启后可恢复项目事实，无法从记录中推断未保存的授权。

建项时，Director 可以用 `onp overview` 取得目录、语言、构建清单、入口和测试的名称样本，以及 Git HEAD。输出不超过 4 KiB，`--limit 1` 到 `10` 控制各组示例数。它不读取源码正文，不创建项目。`truncated` 表示样本不完整，未列出的文件仍可能存在。只有用户授权后才可把进一步调查交给其他角色。

## 模型等级

1. 打开 `/onp model`，选择「新建等级」，输入名称并从 OMP 搜索第一个模型。等级名不含空格和斜线，`reset` 保留给重置命令。
2. 用「添加候选」加入更多模型。选中候选按 Enter 可以上移、下移、写入或清除能力批注、移除候选。列表标出当前首选和不可用项。
3. 在「分配给角色」中指定使用者。多个角色可共享同一等级。也可通过 `/onp model worker` 选择等级，或输入 `/onp model worker 常规` 直接使用已建的「常规」等级。`/onp model worker reset` 解除该角色的分配，保留候选和其他角色的设置。

默认按用户顺序选择第一个出现在 OMP 已认证目录中的候选。Lead 可以按任务选择同等级的其他可用模型。全部不可用时停止。目录检查不探测供应商实时额度，也不会因请求失败而自动重发。用户显式指定的角色模型优先。未分配等级时 Worker、Architect、Lead 和 Director 默认跟随 OMP 会话模型。Reviewer 默认关闭，分配等级后在全项目编排时启用独立审查。更改只影响后续启动，不修改当前对话模型。

支持推理的模型可在候选菜单选择 OMP 声明的档位。`跟随 OMP` 不覆盖宿主设置，`auto` 由宿主按回合判断，可能向 OMP 配置的判断模型另发请求。`provider/id:low` 和 `provider/id:high` 是两个候选，可以放在同一等级，分别排序、填写提示、选派和记录评价。模型目录中无法使用的组合不作为可用候选；明确指定的固定档位与执行证据不符时，ONP 不接受该次结果。宿主报告的档位不证明供应商内部实际计算量。

等级、候选顺序、批注和角色分配保存在 `$XDG_CONFIG_HOME/onp/models/policy.json`，默认位于 `~/.config/onp/models/`，适用于本机各项目。旧的单模型设置在首次编辑时按角色导入同名等级。批注仅供本机查看，认证由 OMP 管理。

候选菜单中的「编辑 Lead 提示」供 Lead 选择 Worker 时参考。「编辑 Director 提示」供 Director 为各领域选择 Lead 时参考。两份提示分别保存，可能随对应角色的请求发送给模型，请勿填写敏感内容。清除提示会保留私人批注。

### 按任务选型

在宿主内用 `onp worker-models mobile` 查看候选和本次选择。Lead 或 Director 可用 `onp choose-model mobile 模型标识 --reason '擅长移动端离线恢复'` 指定同级候选，用 `onp choose-model mobile --reset` 恢复默认。批量派发前可同时预览多个任务。更改后重新取得项目修订号。显式覆盖整批模型可在 `/onp dispatch` 末尾加 `--model=模型标识`，或使用 `/onp orchestrate` 的 JSON 选项 `workerModel`。

`onp observations mobile` 查询以往尝试。结合上下文压缩、交接、验收和返工情况判断适用条件。用 `onp model-note mobile 尝试ID '能快速定位重试问题' --condition '已有复现步骤'` 另存项目批注，可附 `--counterexample '不适用的场景'`。样本只表明对应任务中的表现，不改变用户排序或预算。

| 操作 | 入口 |
| --- | --- |
| 维护工程图、分配任务、查看经验 | [项目编排](#项目编排) |
| 授权角色拆分任务 | [自动建图](#从项目目标生成初始任务图) |
| 并行执行、暂停和恢复 | [并行计划](#批量建任务与并行派发) · [接管与恢复](#派发人工接管与恢复) |
| 验证候选、发布 Stable、导出代码 | [验收与交付](#验收与交付) |
| 操作面板、启动会话、统计用量 | [面板](#omp-控制面板) · [会话](#omp-会话与观测) · [数据与隐私](#数据与隐私) |
| 更新旧版项目 | [迁移](#从旧版迁移) |

## 项目编排

向 Director 说明明确的工程目标。Director 在没有项目时保存目标，已有项目则继续使用。闲聊、探索和一次性查询无需建项。已有 Git 项目使用当前 HEAD 建立 Integration，未提交改动留在用户目录。空目录也可以先规划，在自己完成首次提交之后由 Director 运行 `onp baseline`。开始执行前确认所需源码已经进入基线。工作树使用 Git 中的版本，根目录草稿不会自动合入。

下面以「弱网重试和应用重启后，同一订单只创建一次」为目标，展示代理如何为 `server/orders.ts` 和 `app/retry.ts` 建图。后续示例中的修订号、任务和检查命令请按实际项目替换。

```sh
onp node order.create '按用户和操作标识去重' --domain api --file server/orders.ts
onp node order.retry '持久化并重用操作标识' --domain client --uses order.create --file app/retry.ts
onp contract idempotency '同一用户和标识返回同一订单' --node order.create
onp flow retry --step 'order.retry order.create 请求携带标识' --step 'order.create order.retry 返回已有订单'
onp task server '实现去重' --owner api --node order.create --scope server --accept '并发重试只有一条订单' --seconds 900 --exclusions '不改客户端'
onp task mobile '实现重试' --owner client --node order.retry --scope app --accept '重启复用标识' --seconds 600 --exclusions '不改服务端'
onp budget --seconds 2400 --slots 2
onp ready
onp context mobile
```

- `onp graph components` 展示业务依赖与契约。`graph tasks` 展示前置任务，`graph files` 展示静态导入，`graph sequence` 展示显式业务消息，未定义消息时展示编排事件。`graph state` 从任务历史生成状态转换。上述输出可用于 Mermaid。`graph json` 适合程序读取。可以加 `--domain client` 取子图，或用 `--integration` 对照集成源码。
- `node --uses` 表示运行时依赖，允许成环。需要等服务端集成后才能生成客户端类型时，用 `onp depends mobile server` 设置前置任务。`onp depends mobile` 清空前置。开发依赖必须无环。`ready` 按剩余关键路径从长到短排序。`status` 列出阻塞原因。
- Rust、TS/TSX、JS/JSX 使用整行 `// @onp order.create`，Python 使用 `# @onp order.create`。`onp scan` 重建索引并标记受影响的工作，`onp verify` 只核查当前源码与标记。`onp find create` 查符号，`onp impact order.create` 反查消费者和下游任务。相对导入与 Rust 外部模块只提供静态线索，`inferred` 单列推断。没有覆盖完整语言解析、别名或动态调用。
- 修改 `contract` 的内容或节点才产生新版本。`onp goal '新目标原文'` 修订整个目标。`onp decide persist '跨重启保存' --author client --reason '响应可能丢失' --node order.retry` 会阻塞受影响任务。`onp seen persist 1` 记录已阅，`onp approve persist 1 user` 单独批准指定版本。`onp history` 查修订和交付，后接 ID 查任务、契约、决定、经验、任命或消息流。

### 领域负责人和交接

- Director 用 `onp --at-revision 12 map -` 从标准输入一次提交 JSON。`goal` 为修订后的项目目标，`nodes` 为完整替换的节点，`contracts` 为新版约束，`tasks` 为新增任务。字段可省略。只有目标变化时全部任务受影响，局部修订时需列全变化的节点和契约。节点需要同时提交 `files` 和 `uses`，例如 `{"nodes":[{"id":"order.retry","domain":"client","description":"重启复用原标识","files":["app/retry.ts"],"uses":["order.create"]}]}`。过期修订、缺失引用、任务环会拒绝整批变更。结果中的 `previous` 保留旧关系，`affected` 覆盖修改前后的消费者和下游任务。
- `onp impact idempotency` 返回相关领域和联系人。`onp team --lead Delta` 或 `onp team --domain client` 查看任命、职责、保护范围、入职资料、在途任务和待核清事件。`guide_review` 给出上次入职后需复核的变更修订号，复核前 Lead 卡不再注入旧指引。角色咨询失败时查看 `last_consultation` 和 `onp history`。
- 已有图上用 `onp design --if-revision 12 --scope app --recruit` 只补缺。增加 `--domain client` 只处理指定领域，可让在任 Lead 复核指引。需要保护契约但没有开发任务的领域也能任职，`--max-tasks 0` 限制本轮不得增加任务。
- 拆分任务时写明 `--exclusions`。由独立 Worker 实现；测试编写单列任务，Lead 只规划和复核。旧项目的 Lead 直执任务不再派发。先核清在途尝试，再用 `onp transfer mobile --to worker --scope app/retry.ts --reason '已完成接口核查'`，范围只能缩小。
- 交接前先收回在途任务并取得用户交还。Director 可用 `onp dismiss client Delta --reason '职责调整'` 结束任命，再定向招募。已有独立入职证据时可用 `onp appoint client Delta --model 提供商/模型 --remit 职责 --exclusions 边界 --reason 依据 --guide guide.json` 登记，替换在任人须指定 `--at-revision`。指南包含 `sources` 字符串数组以及 `practices`、`verify` 和 `troubleshoot` 正文。手动登记依赖操作者核实资料来源。
- 核清变更后 Director 用 `onp acknowledge client Delta --through 17` 记录已处理到的修订。回执不批准决定，也不会恢复过期指引。接任者继承未处理变化。查看团队、查询待办和已读回执都不启动模型。

### 给代理的短查询

`onp brief --limit 3` 按关键路径排列各组任务，`actions` 给出所列任务的负责人、建议动作和阻塞原因。可用 `--domain client` 限定领域。`pending_decisions` 给出待决版本，`release_candidate` 只表示全项目任务与决定满足交付前提，仍需授权和实际验收。简报不领取任务。

全项目简报的 `focus` 指出一项值得先讨论的工作，包含相应任务或待决版本的依据。任务在列表截断前参与选择，超时、失效和求助优先核查。`--limit 0` 和按领域查询时省略全局提示内容。`team` 的 `pending` 最多预览每个所列领域的两项变更，完整信息见 `onp team`。首次建图和后续修订都由 Director 在同一批次校验引用、范围格式与依赖。首次校验失败不会保存半份项目。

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

### 记录发现与复核反例

在受管工作树中，Worker 可以在查明关键事实时立即保存，不必等到交接。`onp finding '写入互斥仍会丢更新' --kind ruled-out --evidence '两个请求读取了同一个旧版本'` 记录被推翻的假设。`--kind` 也接受 `fact`（默认）、`open` 和 `next`。正文与证据引用合计最多 2048 字节。不要写入密钥、完整日志或会话原文。

要质疑任务卡中的建议，在同一命令中添加 `--experience retry-keys --version 1`。仅可引用本次尝试实际取得的版本。重复提交相同记录沿用原修订号。旧版反例只保留在历史中。当前版本被质疑后退出默认建议，已取得相关经验且仍在执行的 Worker 可以在 `onp updates` 中看到状态变化。经验更新不改变已批准的契约。

负责人用 `onp history retry-keys` 查看原版本、`findings` 和复核依据。复查后若建议仍然适用，用 `onp uphold retry-keys 1 --by client-lead --evidence '重启后重放测试通过'` 保留该版。契约变化后必须重新核对并发布新版。要修订或退回被质疑的版本，在 `experience` 或 `retire` 命令中加 `--version 1` 指明当前版。检查期间若还需排除同版本的新反例，在命令前加 `--at-revision` 和检查时的项目修订号。

工作树内的 `onp context` 以及同任务的新尝试会按预算恢复发现。`outdated` 表示原任务目标或契约版本已变化。比较 `finding_count` 和返回的 `findings` 条数，需要时用 `onp context --full` 获取其余证据。首次读取新建议版本会记入项目修订历史。受管 Worker 在官方 OMP 压缩后重新取得任务卡。使用 `context`、`start` 或 `dispatch` 的 `--independent` 可隔离前任判断和经验。以此模式启动的执行者即使查询 `--full` 也保持隔离。该限制仅控制 ONP 提供的信息，不能阻止有 Shell 权限的进程直接读取文件。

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

独立咨询需要 Git 基线。已有任务时可继续增补。先用 `onp plan` 取得当前修订号。下面假设返回 12，允许的交付路径为 `server` 和 `app`。

```sh
onp design --if-revision 12 --scope server --scope app
onp graph json
onp brief
```

`design` 先咨询 Architect。存在空缺时，Director 按领域选择具名 Lead 并说明依据。各领域 Lead 核实入职资料、给出本域新增任务，再由 Director 协调依赖。各角色使用独立的 OMP 会话，检查同一集成提交。Rust 核对写入范围、对象引用和任务依赖环，全部通过才一次写入工程图。已有节点可按原定义复用，修改原定义用 `map`。默认最多 4 个领域、16 个新任务，可用 `--max-domains` 和 `--max-tasks` 调整。`--lead-model` 可指定可用的 Lead 模型，已分配等级时限于该等级。`--architect-model` 可单独指定 Architect。

角色提出的产品选择保留为待批准决定，阻塞受影响的任务。用 `onp history 决定ID` 核对正文和版本。明确同意后用 `onp approve 决定ID 版本 批准人`，再预览新计划。管理调用会留下时间账目，即使建图失败也需要重新读取修订号。

已有图只需补齐或复核负责人时，可一次指定多个领域，例如 `onp design --if-revision 12 --recruit --domain server --domain app --scope server --scope app --max-tasks 0`。空缺合并提名，未过期且选型不变的指南不重复调查。确实需要重审时对明确指定的领域加 `--refresh-guide`。只更新指南、没有新任务或提案时不再调用 Director 协调。复核不代表已读或批准。

经授权可给这条命令加 `--onboard-parallel 2`，在项目空闲槽位和预算内并发入职。每位 Lead 独立检出同一基线、单独预留和结算，整批校验后才更新图。默认串行。任一成员被取消或项目修订发生变化，整批草案不能写入。中断后核对 `recover` 中的 `consultation` 和 `parallel_consultations`，逐一确认进程停止后再用 `return-role ID --stopped` 归还。

### 从需求直接推进到交付

授权建图和交付时，可在 `orchestrate` 加 `--design` 和可重复的 `--scope`。已生成任务图的项目继续执行时省略这两项。

```sh
onp orchestrate --if-revision 12 --design --scope server --scope app \
  --parallel 2 --review-model "$REVIEW_MODEL" --max-rework 1 \
  --reviewer qa --environment local --release -- node verify.mjs
```

`--review-model` 在待审候选上启动独立 Reviewer，使用候选工作树、需求、适用契约和已批准决定。任务卡不含交接、经验或先前归因。Reviewer 的通过意见仍需经过命令验收。拒绝意见进入 `history` 和下一次任务卡的 `counterexample`。`--max-rework` 按每次编排、每项任务限制额外尝试次数，默认 0。额度用尽后任务暂停，核对反例后用 `resume` 恢复。命令失败或格式无效的意见会停止编排，不会触发自动重试。

每次管理或审查调用占一个项目槽位，默认预留 120 秒，`--role-seconds` 同时调整预留和期限。按实际时间累计，`status` 显示 `consultation_ms`。这些会话只开放源码读取和搜索工具，工具限制不提供系统级隔离。若监督进程异常退出，先用 `onp recover` 核查 `state.consultation`，确认进程停止后用 `onp return-role 调用ID --stopped` 结算。

### 执行阶段的领域管理

Director 使用 `dispatch` 或 `orchestrate` 时，默认由当前单一领域的在任 Lead 管理委派的 Worker。咨询额外占用项目时间和槽位，按上面的 `--role-seconds` 计。只授权执行、不授权追加领域咨询时，面板选择“不追加 Lead 咨询”，CLI 加 `--workers-only`；斜杠派发也支持该参数，斜杠编排的 JSON 选项用 `workersOnly: true`。这不取消显式建图、独立审查或已有复核要求。无任命、手工 `start`、独立 Lead 会话自己派发时不另起管理 Lead。

1. **派前。** 新规划中由同一任期的 Lead 提出的任务，分工仍有效且没有改选时可以直接执行。旧任务、返工、改选或相关变更需要重新判断。同一批、同一领域合并询问一次。Lead 可给指导、在 Worker 等级内调整选型或要求 Director 决定。显式 `--model` 不能改。未完整回答或有人升级时整批不启动 Worker。
2. **执行中。** `team` 的 `duty` 区分咨询、历史直执、等待 Worker、待复核、阻塞、时间不足、升级、恢复与休眠。等待期间不维持常驻模型。剩余时间进入最后 20%（最多提前 60 秒）时，下一次已有请求会提示尽快收尾。无法安全完成就保存检查点并阻塞交接。没有新请求时可能收不到提示。
3. **交回。** 整批执行结束后按候选逐项只读复核，在单槽项目也可运行。阻塞或确认超时只检查已固定的检查点或基线，保留原工作树，不提交、不自行续时。Lead 可给下一次尝试建议或升级给 Director，任务仍暂停。发生接管、撤权或范围外修订时需先核对现场。`onp summary --since 42` 的 `lead_reports` 按领域和任务汇总本段最新交接；`onp changes --task mobile --since 42` 可追踪实际咨询与作业。
4. **补复核。** 如已有候选仍显示 `lead_review`，用面板的“请负责人复核候选”，或让 Director 执行 `onp lead-review mobile --if-revision 42`（换成当前修订号）。它也可接手旧版的待审 Worker 候选，不重跑开发。正常全项目编排会接续这些复核。若被升级，先处理问题，再退回候选或恢复后重新复核。`ready` 仅表示可以独立验收，不会自动通过、合并或发布。

原生 Hub 中 `交给` 标示受管 Worker，`归属` 仅说明组织关系。Lead 作业按 `dispatch`、`handback`、`blocked` 或 `budget` 标明实际工作。OMP 按宿主会话登记父级；不要从 `By parent` 推断组织关系。项目报告的 `project.summary.lead_management`、尝试的 `lead` 和 `runs[].lead_phase` 用操作修订号关联，`usage.by_lead_phase` 是同一用量的分组，不再加到总数。指导、理由和复核正文只在项目内查看。

### 从任务图推进到交付

`orchestrate` 授权处理指定修订下的**全项目任务**，包括已有待审项和后续解锁的依赖。只授权一批或一个领域时使用 `dispatch`。下面假设 `plan` 返回修订号 42，项目的验收程序是 `node verify.mjs`。

```sh
onp plan --parallel 2
onp orchestrate --if-revision 42 --parallel 2 --reviewer qa --environment local --release -- node verify.mjs
```

先处理待审、已验收的候选，再选择一批可并行任务。每批全部交审后，按任务 ID 依次检查独立候选和合并版本。下游任务从新的集成提交启动。默认停在 Integration，显式指定 `--release` 才会核对最终提交的证据覆盖并更新 Stable。成功时返回本次 `summary`。`--model`、`--max-bytes`、`--advice` 适用于每一批。

只有操作方能指定可信验收程序。`ONP_CHECK_TASK` 给出任务 ID，`ONP_CHECK_ACTION` 表示首次执行的动作，不保证每个阶段再次执行。需要额外的只读审查时可为 Reviewer 分配等级或指定 `--review-model`。模型意见不能替代验证结果。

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

用工程面板指定独立验收人、环境和可信命令。以下给出对应的操作端参数，不是模型可调用的操作。程序按任务验收条件、前置与传递依赖、批准版本及相关文件确定验证输入。把全部依赖登记在图上，使用能独立检查该功能的窄配方。审批或模型交接都不是测试凭证，命令行与结果会进入历史，勿写密钥。

同输入首次登记 `check-start`，成功后按 `verification.grant` 复用，`reused` 区分复用与实跑。并发、未结算、失败和更换命令不会获准重复执行。先修正原因，提供新的相关输入。合并仍校验源码与证据；发布不重跑程序，要求全部任务有当前环境的证据，且指定配方在其中。若需要新的联合行为检查，应将其列为独立验收需求并绑定相关依赖。

验证使用 Linux `/usr/bin/bwrap` 与用户命名空间。只提供系统运行时、临时目录与隔离工作树 `/work`，不继承宿主会话、网络、凭据或用户主目录。配方须能离线运行，并使用工作树内或系统提供的依赖。沙箱不可用时不会退回宿主执行。这不是对任意外部终端的管控，也不能判别可信配方内部是否重复执行了同一个用例。

```sh
onp accept server --reviewer qa --environment local -- node verify.mjs
onp merge server --reviewer qa --environment local -- node verify.mjs
onp accept mobile --reviewer qa --environment local -- node verify.mjs
onp merge mobile --reviewer qa --environment local -- node verify.mjs
onp release --reviewer qa --environment local -- node verify.mjs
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

在官方 OMP 的 Director 或 Lead 会话输入 `/onp`。没有项目时会提示回到对话描述目标。菜单使用 OMP 原生选择器。默认用 ↑ ↓ 移动、Enter 选择、Esc 或 Ctrl+C 取消当前层。在首页取消即回到对话。面板关闭后后台编排继续运行。项目列表每两秒检查一次修订变化。输入或确认期间保留原修订。

Director 输入框上方会在进入会话、提交对话和处理项目操作后提示当前事项与修订号。在面板首页选「回到对话」，或在任务、决定详情里选「回到对话讨论…」，会把带修订号的问题填入 OMP 原生输入框。可以修改或清空，按 Enter 才发送。已有草稿会保留。讨论方案不会自动标为已阅或批准。

| 入口 | 可用操作 |
| --- | --- |
| 团队 | 查找领域负责人、任职范围、模型、入职资料、执行者、归属冲突和待核清变更 |
| 任务 | 查看目标、范围、依赖、阻塞、尝试和检查。按任务状态接管、交还、暂停、恢复、补充信息、退回、验收、合并或复验 |
| 决定 | 查看依据和版本，单独标为已阅或批准。批量已阅仅涉及确认框列出的本页版本。批准人记为 `user` |
| 调度 | 设置领域和并行上限，预览派发，调整预算与槽位，启动全项目编排。Director 可从目标建图 |
| 交付 | 查看集成、Stable、最近事件和现场。登记基线、结算已停止的管理角色、验收发布或导出 |
| 模型等级 | [调整候选顺序、批注和角色分配](#模型等级) |

单批领域与并行上限只在本次面板内生效。预算与槽位是项目设置。面板验收命令可直接输入 `npm test` 这样的简单命令，按空白分隔参数。参数含空格、引号或特殊字符时用 JSON 数组，例如 `["grep","-q","total = 12","total.ts"]`。命令直接按参数运行，环境记为 `local`。同一次打开面板期间，可沿用上次成功验收的命令与验收人。合并、发布前仍会分别展示参数并请求确认。关闭面板后清除快捷选择，项目验收记录保留。

`onp panel` 可从 CLI 读取相同快照。`onp panel --since 42` 在修订未变时只返回修订号。面板用 `onp --at-revision 42 claim mobile` 这样的命令防止旧画面覆盖新状态。`onp seen-batch format:1 retry:2` 一次标记多项已阅，版本不匹配时整批拒绝。已阅与批准独立记录。

## OMP 会话与观测

`onp` 和 `onp run` 都进入 Director 对话。`onp` 将运行编号写到标准错误，模型输出仍由 OMP 提供。用 `run` 可传入启动参数或命令行需求。

```sh
onp run -- -p '找出这个项目的测试入口，只读分析'
onp run --observe
onp list
```

默认模式在主会话处理新需求时附加路由指引。`[ONP direct]` 表示直接回答或单个 Worker 处理，`[ONP prune]` 表示只保留必要环节，`[ONP full]` 表示需要跨域协调。标记由 Director 随首次回复给出，无需单独发送分类请求。严格的输出格式优先，未看到标记会记为 `unreported`。标记是模型声明，可结合子代理用量和实际验收判断它是否奏效。`--observe` 是非受管的事件采集对照，不授予 ONP 操作权。直接运行 `omp` 不启用 ONP。

新需求直接在对话中提出。保存目标后，先核对工程图和授权范围，再开始需要额外资源的工作。

使用 `/onp brief`、`/onp status`、`/onp ready`、`/onp graph tasks`、`/onp context mobile`、`/onp impact order.create` 和 `/onp recover` 查询项目。`/onp pause mobile 原因`、`/onp resume mobile`、`/onp claim mobile`、`/onp handback mobile` 用于干预。项目正文可能随任务卡进入模型上下文。

`/onp plan 2 client` 预览指定领域的并行计划，`/onp changes 12 mobile` 查看任务增量，`/onp notify 任务ID 尝试ID 主题 正文` 补充项目事实。这些命令直接调用 CLI。

Director 或 Lead 可用 `/onp dispatch 42 2 client` 执行一次预览的批次。Director 可用 `/onp orchestrate 42 2 qa local --release ["node","verify.mjs"]` 推进全项目。两者均在后台运行，按角色模型配置派发。`/onp wait` 等待本会话的编排结束，包含最后的验收。命令数组按 JSON 解析，保留空格和参数边界。

在 OMP 主界面按 `Alt+A` 查看原生 Agent Hub。面板、斜杠命令和 Director 直接调用 CLI 发起的 Architect、招募与协调 Director、Lead、Worker 和 Reviewer 都登记为原生作业。选中一个身份查看该次工作的模型、活动、工具和回复。执行任务的 `bind` 事件保留任务、尝试、代理和作业的对应关系，咨询在 `role-end` 留下关联。原生记录可能包含代码、工具参数和结果，只在本机按 OMP 会话设置保存，不进入脱敏报告。

原生 Agent Hub 或 RPC 向受管 Agent 发送的操作员消息，作为「提示」按上述指导规则记录。Agent 之间通过 `agent://实际ID` 补充业务信息时，执行任务仍按 `notify` 规则每个发送者保留最新一条；只读咨询在下一次请求中收到补充材料，不会因此取得新权限或自动多发请求。取消执行作业只撤销对应尝试；取消咨询会停止所在的设计或审查流程。OMP 取消回执只表示宿主收到请求，需查看编排结果与 `recover` 确认外部进程和预留。宿主断开后监督进程停止继续派发，已有外部操作仍需核查。

使用 OMP RPC 的 `cancel_subagent` 和 `steer_subagent` 时，父会话需要保留会话文件。`--no-session` 下使用 `/onp pause` 与 `/onp notify`。RPC 取消还需检查 `data.cancelled`。

Director 可单独调用 `/onp design 12 ["server","app"]`，也可使用下列组合命令。`design` 数组列出授权路径。未覆盖的执行和规划角色沿用当前会话模型。`reviewModel` 填写本机配置的模型标识。

```text
/onp orchestrate 12 2 qa local --release {"design":["server","app"],"reviewModel":"provider/model","maxRework":1,"command":["node","verify.mjs"]}
/onp wait
```

### 代理怎样使用 ONP

`onp run` 默认启动 Director。用 `onp run --role lead` 可以开启领域负责人会话，也可以指定 `architect`、`worker` 或 `reviewer`。只有 Director 报告路由。OMP 子代理按定义名匹配角色，支持 `architect`、`lead`、`domain-lead`、`reviewer`、`security-reviewer` 以及带 `onp-` 前缀的名称。其他子代理默认获得 Worker 指引。角色匹配不会自动创建 OMP 代理定义，也不会授予额外权限。

公共 Skill 与当前角色的 Skill 随二进制分发，自动加入系统提示。只读咨询改用精简的角色约束和本次任务说明。`onp skill` 列出主题，`onp skill lead` 查看当前版本的完整指引。`onp skill graph` 按需提供工程图操作说明。用户也可以输入 `/onp skill lead`。`--observe` 保持纯观测。

ONP 不向模型注册额外工具。扩展按当前代理的活动工具给出一句调用提示。OMP 19.7.0 的 `bash` 可直接执行 `onp brief --domain client --limit 3`。需要组合查询时，`eval` 可通过 Python 的 `sh('onp brief')` 或 JavaScript 的 `await sh('onp brief')` 取得结果，筛选 ID 后再取 `onp context 任务ID`。运行时以宿主实际提供的语言为准。两种工具都不可用时，由负责人提供必要输出。

在 `start` 或 `dispatch` 的工作树中，`onp brief` 显示当前尝试和剩余时间。`onp context` 和 `onp checkpoint` 自动定位本次尝试。重新获取任务卡时默认沿用派发时的字节和经验条数限制，显式参数仅调整本次查询。`onp handoff '改动、检查结果和风险'` 写入交接记录，`onp handoff --blocked '需要解决的问题'` 标记阻塞。受管 Worker 正常退出时若最后一条交接仍为阻塞，任务暂停并保留工作树。负责人从 `onp history 任务ID` 查看全部交接。旧尝试不能写回。工作树内的 CLI 限制不等于操作系统级隔离。

### 运行统计与反馈

**反馈整个项目**　在官方 OMP 的 Director 或 Lead 会话输入 `/onp report`。每次生成一个新文件，界面会显示路径。交给 ONP 开发者分析时只需提供你检查过的这份 JSON。默认位置是 `$XDG_STATE_HOME/onp/reports/`，未设绝对路径时使用 `~/.local/state/onp/reports/`。文件名包含生成时间和本机进程号，分享时可自行改名。文件不会自动上传。

扩展调用宿主内的 `onp report`，标准输出只有路径。生成过程不向模型发请求，不推进工程修订。JSON 格式为 `onp.feedback.v1`。以下示例用 `jq` 读取摘要和数据缺口，分析文件时无需启动 OMP。

```sh
file=$(onp report)
jq '{schema, onp_version, revision, coverage, usage, summary:.project.summary, counts:.project.counts}' "$file"
jq '.runs[] | select(.gaps | length > 0) | {id,role,operation,gaps}' "$file"
```

- `project` 按导出时的修订给出目标版本数、决策、任务、尝试、交接与压缩次数、咨询、验收、发布和预算。`counts` 统计各类工程事件。`additional_attempts` 包括中断后继续执行，实际驳回另见 `counts.reject`。检查数量统计可执行检查，审查意见另外记录。
- `runs` 含本机已关联运行的路由、工具统计、响应状态、人工评价、匿名参与者及逐轮用量。`operation` 用启动事件的修订号连接工程事件和尝试。交互会话的 `operation` 为空。模型编号在整份文件内一致，参与者编号在各运行内有效。工程时间相对建项，轮次时间相对运行的统计起点，单位为毫秒。
- `usage` 按角色、模型分类，子代理单列。各分类是同一批轮次的不同视图。`main_active_ms` 累加各运行主会话的完整活跃区间，`main_active_union_ms` 扣除重叠部分。`injection` 是扩展添加的角色指引和简报的 UTF-8 字节数。`assignment_bytes` 是受管执行与咨询的启动输入字节数。这些数字不能换算为模型实际接收的 token。
- `coverage` 列出应有的受管操作数、缺失的操作编号、无效关联、不可读取的运行和未知用量轮次。逐运行 `gaps` 标识还在进行、意外中断、日志损坏等情况。只统计能读取的部分。当前会话通常仍在进行，结束后可在下一次会话重新导出。

定位上下文增长时，先按 `runs[].kind` 区分主对话 `interactive_director`、咨询 `consultation`、执行 `execution` 和其他交互。`main_context` 提供首次、末次、峰值输入和缺失轮次。`project.milestones` 记录首次咨询、设计和执行的相对时间；`usage.by_phase` 按请求开始时的工程阶段归类。`hub_registered` 表示有原生注册证据，不能证明使用者已查看。`failure_class` 仅给出可确定的失败类别。

`turns[].input_tokens` 包含普通输入和缓存读写，`input_delta` 比较同一参与者的相邻两轮，缺失时不跨轮推算。`preceding_tools` 按类别统计请求前的工具返回，`tool_outputs` 是整次运行的统计，只计外层返回。文本按 UTF-8 字节，非文本按块数。并行工具的耗时可能重叠。这些数据可用来找调查线索，不能直接把输入增量归给某一个工具。`requested_effort` 是受管请求档位，`configured_effort` 用于核实自动选择，`observed_effort` 是请求时宿主报告的档位。旧记录没有的字段不作推断。

```sh
jq '.runs[] | select(.kind=="interactive_director") | {id,main_context, growth: [.turns[] | select(.role=="main" and .input_delta>0) | {phase,input_delta,preceding_tools}] | sort_by(.input_delta) | reverse | .[:5]}' "$file"
```

报告是整个项目的累计快照。比较同一项目的两份文件时不要把总数相加。跨运行关联从启用此版本起生效。建项前的对话、缺少关联的旧运行、其他机器或项目路径的日志均不自动计入。移动目录后仍能读取工程证据。只从本机记录无法判断漏掉了多少旧交互会话。个人体验、等待原因和任务质量需由使用者核实。

**查看单次运行**　把 `onp list` 中的编号填入 `id`。确认结果后，选择 `pass`、`rework` 或 `fail`。返工后复验可以再写一条反馈。

```sh
id=你的运行编号
onp report "$id"
onp feedback "$id" rework '遗漏了重启后的验收场景'
onp feedback "$id" pass
onp export "$id" > "$id.json"
```

`onp report 运行编号` 仍输出终端摘要。单次运行只含该进程内的主会话与子会话。`onp observations 任务ID` 和 `onp summary --since 修订号` 会包含业务资料，请勿直接分享。

### 数据与隐私

- 项目关联索引在本机状态目录 `onp/projects/` 下，按项目根目录和建项时间区分。反馈 JSON 只保留允许的类别、数字、相对时间和文件内部编号。排除业务正文、模型名、提交哈希、路径、命令、错误原文和评价备注。时间分布、任务关系和少见的操作顺序仍可能暴露项目特征。
- 记录目录是 `$XDG_STATE_HOME/onp/runs/`，未设置时使用 `~/.local/state/onp/runs/`。`events.jsonl` 按事件保留时间、匿名会话、角色、深度、模型和工具名、响应状态及用量。`feedback.jsonl` 包含自己填写的备注。运行事件不采集源码、提示词、回复正文、工具参数、工具结果或凭据。OMP 自身的历史记录与供应商日志由各自配置管理。
- `onp export 运行编号` 只输出结构化统计，保留相对时间、路由、每轮用量和验收结果。模型和会话改用运行内编号。备注、真实名称、运行编号和绝对时间留在本地。ONP 不上传日志。
- 主代理活跃时间累计完整的 `agent_start` 到 `agent_end` 区间，包含期间的工具和等待时间。进程总时间还包含交互空闲。未结束区间单列。请求钩子可能漏掉供应商探测或重试，不能用作硬限额。
- 已知总量按输入、缓存读取、缓存写入、输出相加。可能包含在输出中的推理量单列。全零用量按未知处理。有未知轮次时总数仅表示已知部分。token 数与账单金额分别看待。

## 从旧版迁移

旧版 ONP 的格式 1 快照可直接读取。首次写入时先在 `.omp/onp/.runtime/schema-1-r修订号.json` 保留旧快照，再迁移为格式 2。遇到未知版本或同名备份内容冲突会停止写入。原有 `owner` 和验收历史保留。请在团队页核对空缺和归属冲突，旧咨询不会自动转为任命。

旧版 `enh` 用户请先停止派发，保存工作树和运行记录。新命令名为 `onp`，版本号仍为 0.2.0。确认新命令可用后，可以用 `cargo uninstall enh` 移除旧安装。

- 已有项目请先备份 `.omp/enh/`，确认没有正在执行的任务，再将该目录迁至 `.omp/onp/`。如有受管工作树，在项目根目录使用 `git worktree repair` 并传入各工作树的新路径。将源码中独占注释行的 `@enh` 改为 `@onp`，运行 `onp scan` 和 `onp recover` 核对结果。旧的 `refs/enh/` 引用仍固定历史提交，请保留。
- 如需查看历史运行，把原状态目录下 `enh/runs/` 中的运行目录复制到 `onp/runs/`，保留运行编号，遇到同名目录先核对内容。状态目录取 `$XDG_STATE_HOME`，默认是 `~/.local/state`。
