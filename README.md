# ONP

ONP 是一个面向 Git 项目的多代理开发编排工具。它将需求、接口契约、任务和验收结果关联到具体的代码版本。多个代理并行开发时，你可以查看谁在修改哪些文件、哪些任务受接口变更影响，以及哪个提交已经通过验收。

ONP 提供独立的 Rust CLI 和内置的 [Oh My Pi（OMP）](https://github.com/can1357/oh-my-pi) 扩展。命令行和终端面板共用一份项目状态。关闭模型会话后，仍可查询进度、核查交付记录和导出代码。

[快速开始](#快速开始) · [使用手册](docs/usage.md) · [架构](docs/architecture.md) · [贡献指南](CONTRIBUTING.md)

## 安装

使用 Git 获取源码，安装支持 Rust 2024 的稳定版 Rust 工具链和 C 编译器。请将 Cargo 的二进制目录加入 `PATH`，默认位置为 `~/.cargo/bin`。

```sh
git clone https://github.com/machinacanis/oh-new-pi.git
cd oh-new-pi
cargo install --locked --path .
onp --version
```

- **本地项目管理**只需安装 `onp`。隔离工作树和集成交付还需要支持 `git merge-tree --write-tree` 的 Git、已配置的提交身份和可用的基线提交。
- **对话、自动建图和代理执行**需要另外安装官方 OMP，在 `PATH` 中提供 `omp` 并配置模型。ONP 0.2 的扩展以 OMP 19.7.0 为接入基线。扩展随 CLI 分发，无需单独安装插件或 npm 依赖。

更新时在新版源码目录重新执行安装命令。`cargo uninstall onp` 卸载 CLI，保留项目和运行记录。旧版用户请先阅读[迁移说明](docs/usage.md#从旧版迁移)。

## 快速开始

### 在已有仓库中使用 OMP

进入目标仓库，在终端运行 `onp`。可以先询问项目情况，再决定是否创建项目。

> 只读检查这个仓库，找出下单请求的重试逻辑和现有测试。

> 在这里建立项目，目标是网络中断后重试同一请求只生成一笔订单。

建项会保存目标并索引源码。已有 Git 提交时，ONP 使用当前 `HEAD` 作为集成基线。根目录中尚未提交的改动不会自动进入代理工作树。建项、调用架构师设计任务和派发工作分别授权。

在会话中输入 `/onp` 打开[终端面板](docs/usage.md#omp-控制面板)，查看任务、待批准决定、调度和交付记录。

### 只用 CLI 规划一个任务

下面的示例在新目录中创建项目，声明一个业务节点及其契约，再查看执行者会收到的任务卡。无需 OMP、模型凭据或 Git 提交。

```sh
mkdir onp-demo
cd onp-demo
onp init '网络中断后重试同一请求只生成一笔订单'
onp node order.create '创建订单' --domain api
onp contract idempotency '同一用户重复提交同一请求标识时返回原订单' --node order.create
onp task deduplicate '实现下单去重' --owner api --node order.create --scope server --accept '两个并发请求返回相同订单号'
onp context deduplicate
```

任务卡中应包含 `idempotency` 契约、`server` 写入范围和并发验收条件。此时尚未执行任务。要开始隔离开发，先将所需源码提交到 Git，再用 `onp baseline` 登记基线。

## 从计划到交付

| 目标 | 常用命令 | 结果 |
| --- | --- | --- |
| 查找受影响的工作 | `onp impact order.create` | 追踪依赖和关联任务 |
| 预览并行计划 | `onp plan --parallel 2` | 依据依赖、路径冲突、预算和槽位选择任务，返回项目修订号 |
| 执行与干预 | `onp dispatch`、`onp pause`、`onp claim` | 在隔离工作树执行，按需暂停或由用户接管 |
| 核查中断现场 | `onp recover` | 列出未结算尝试和需要核查的状态 |
| 验收与合并 | `onp accept`、`onp merge` | 分别检查候选和合并结果，推进集成版本 Integration |
| 发布与导出 | `onp release`、`onp clean --stable --dry-run` | 完整验收通过后更新 Stable，预览导出时会移除的源码标记 |

完整参数和授权范围见[使用手册](docs/usage.md)。需要处理整张任务图时，请先阅读[全项目编排](docs/usage.md#从任务图推进到交付)。

## 安全与数据

- `.omp/onp/project.json` 可能包含需求、决定、交接和验收命令。公开仓库前检查项目记录，避免在命令参数中传递凭据。迁移时同时保存相关 Git 引用。
- 运行统计默认保存在 `$XDG_STATE_HOME/onp/runs/` 或 `~/.local/state/onp/runs/`。OMP 和模型供应商各自管理会话与请求。详见[数据与隐私](docs/usage.md#数据与隐私)。
- 工作树用于隔离改动。拥有 Shell 权限的进程仍可访问其他文件和网络。仅运行可信的验收命令。时间预算不能保证供应商请求次数或账单上限。

## 开发与贡献

[贡献指南](CONTRIBUTING.md)说明开发环境、问题报告、测试选择和变更审查流程。了解设计时可从[订单重试场景](docs/prototype.md)入手，再查阅[产品规格](docs/specification.md)、[设计决策](docs/design.md)和[验收场景](docs/validation.md)。规格包含尚未实现的目标，当前可用功能见[使用手册](docs/usage.md)。

## 许可证

ONP 采用 [MIT 许可证](LICENSE)。
