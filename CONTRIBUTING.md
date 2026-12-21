# 参与 ONP 开发

从[使用手册](docs/usage.md)了解当前行为，从[产品规格](docs/specification.md)查目标行为。两者存在差距时，请在问题报告或变更说明中注明当前版本、实际结果和目标场景。

## 提交问题

请给出操作系统、`onp --version`、涉及的 OMP 和 Git 版本、最小复现步骤、预期结果与实际结果。调度问题还需要说明任务依赖、可写范围、并发数和当时的项目修订号。优先使用临时项目和虚构数据复现。

请勿在公开 Issue、补丁和测试数据中粘贴凭据、私有仓库地址、完整会话、原始实验包或 `.omp/onp/project.json`。该文件可能包含需求正文、命令参数与交接记录。分享 `onp export` 生成的统计前也请检查内容。

## 准备开发环境

ONP 运行在[官方 OMP](https://github.com/can1357/oh-my-pi) 上，先确保 `omp` 在 `PATH` 中。开发需要支持 Rust 2024 的稳定工具链、C 编译器、Git、Node.js 和 npm。`package.json` 锁定扩展类型所针对的 OMP 版本。

```sh
npm ci --ignore-scripts
cargo build --locked
target/debug/onp --version
```

Rust 在编译时嵌入 `omp/` 下的插件和 `skills/` 下的角色指引。修改后重新构建，再用 `target/debug/onp` 运行示例或测试。集成脚本默认读取这个二进制，也可通过第一个参数指定其他构建。

## 从需求到合并

1. **界定行为。** 用可观察的结果描述问题。行为变更关联[需求编号](docs/specification.md#需求与验收对应)和[验收场景](docs/validation.md)。遇到新场景，写明输入、预期结果和失败时应保留的状态。
2. **确定边界。** 单个缺陷可直接在补丁中说明。涉及公共命令、存储格式、执行权限或多个领域时，先说明依赖、兼容性、迁移和回退办法。重要取舍记录在[设计决策](docs/design.md)，保留被替代的要求和理由。
3. **实现并验证。** 一次变更集中解决一个问题。用类型、命名和测试表达行为。工程状态与权限规则由 Rust CLI 统一处理，插件通过官方 OMP 扩展接口调用。修复缺陷时提供可复现的回归场景。
4. **提交 Pull Request。** 概述用户能观察到的变化、对应需求或问题、执行过的检查及结果、未覆盖范围和风险。更新受影响的使用说明。行为尚在设计中时，在规格中标明状态。
5. **审查与交付。** 对照原始需求验证补丁及合并后的行为。检查权限、失败恢复、兼容性和历史回归。修改验收标准时解释原标准为何失效以及新的覆盖方式。区分代码已合并、项目 Stable 已通过验收和软件已对外发布。

使用 ONP 自身管理开发时，在 OMP 宿主会话中用 `onp brief` 和 `onp verify` 核对项目。工作树从已提交的 Integration 建立。评审和测试前核对候选提交，合并后再核对集成提交。具体操作见[验收与交付](docs/usage.md#验收与交付)。

## 选择检查

按改动选取相关命令。涉及多层时同时检查调用方。报告与项目测试会启动隔离的官方 OMP 会话，需要 Node.js 和 `omp`。运行 Node.js 集成脚本前先执行 `cargo build --locked`。宿主集成脚本使用本地回环服务，结果用于验证协议和流程，真实模型表现需另行评估。

| 改动范围 | 检查命令 | 关注点 |
| --- | --- | --- |
| Rust 格式与静态检查 | `cargo fmt --check` 和 `cargo clippy --locked --all-targets -- -D warnings` | 格式、编译与警告 |
| Rust 测试 | `cargo test --locked` | 单元测试与运行报告 |
| TypeScript 插件 | `npm run check` | 官方扩展接口与类型 |
| 工程图、调度、交付 | `node tests/project.mjs` | 临时 Git 项目、任务状态、恢复和导出 |
| 角色、观测、Worker | `node tests/omp.mjs` | 官方 OMP 会话、工具和用量事件 |
| 建图、独立审查、返工 | `node tests/management.mjs` | 管理角色边界和验收结果 |
| 后台编排与取消 | `node tests/orchestration.mjs` | 任务绑定、通知、撤权和结算 |
| 终端面板 | `node tests/panel.mjs` | Linux 上的真实交互，需要 `tmux` 和 `omp` |
| 本机 Web 工作台 | `node tests/web.mjs` | Linux、Bun、支持 Collab 的 OMP 和 Chrome（可设 `CHROME_BIN`），本地回环模型和独立浏览器 |
| 文档与命令示例 | 在临时目录运行受影响的示例，检查相对链接和标题锚点 | 使用已构建的 CLI，避免改动真实项目 |

`web/vendor/` 是为离线 Cargo 安装保留的 wterm 分发资源。仅在升级锁定的 `@wterm` 依赖时用 `npm run vendor:web` 从已安装依赖重新生成，并保留许可证。修改工作台源文件后和修改扩展一样，需要重新构建 Rust 二进制。

## 文档维护

- [README](README.md) 面向首次使用者，保留安装、最短示例和能力边界。[使用手册](docs/usage.md)维护命令、参数和迁移说明。
- [产品规格](docs/specification.md)定义可验收要求。保留已有编号。更新目标行为时同步维护对应的[场景清单](docs/validation.md)。
- [架构说明](docs/architecture.md)解释组件关系和状态变化。[宿主实验](docs/omp-integration.md)记录版本、条件、观察和局限。实验数值只适用于所列环境。
- 仓库内文档应能独立阅读。将影响实现的结论、依据和限制写入对应主题，避免依赖个人机器配置和会话历史。
