# 项目速查

OpenShell 是面向 Windows、macOS、Linux 的桌面 SSH 客户端，提供主机管理、多会话终端、文件传输和 Linux 远端只读监控。不含移动端与企业专属功能。正式设计、验证边界及版本历史查根目录 `ARCHITECTURE.md` 相应小节；使用说明见 `README.md`。

## 定位入口

- `web/`：React + TypeScript + Vite。`main.tsx` 管理工作区与会话，`hosts.tsx` 管理主机，`session.ts` 接入 xterm.js、输入输出与 PTY 尺寸；`sftp.tsx` 管理双栏文件工作区，复用 `main.tsx` 的跳板匹配。
- `web/system-layout.tsx` 管理左栏布局偏好；`SystemSummary.tsx` 展示摘要；`MonitorPanel.tsx` 协调监控视图与取消；`monitor-samples.ts` 共享采样；`monitor.ts` 定义数据和计算逻辑。
- `src-tauri/`：Tauri 2 桌面壳、命令桥接及本机数据。监控入口 `src/monitor.rs`，并发与限频见 `src/operations.rs`。
- `crates/openshell-ssh/`：Rust、Tokio、russh，处理 SSH、PTY、多级跳板、上游代理（src/proxy.rs）、端口转发及 SFTP。`crates/openshell-monitor/` 负责 Linux 只读命令与解析；`crates/openshell-diagnostics/` 负责本机网络诊断。
- `tests/ui/workspace.spec.ts`：Playwright 模拟 Tauri IPC；Rust 采集与 SSH 回环用例分别见对应 crate 的 `tests/sampling.rs`、`tests/loopback.rs`。

## 按需运行（仓库根目录）

文档要求 Node.js 22.12+、npm、Rust 1.92+。原生依赖按 `ARCHITECTURE.md`「本地开发」准备。首次安装 `npm ci`；桌面开发 `npm run tauri dev`，仅前端 `npm run dev` 不等于真实 SSH。

- `npm run check`：端口转发契约及 TS 类型；`npm run build`：含检查的生产前端构建。
- `cargo test -p openshell-monitor --locked`：监控；`npm run test:core`：非桌面 Rust 工作区。
- 首次浏览器准备 `npx playwright install chromium --only-shell`；`npm run test:ui` 会构建前端。已有最新产物时可用 `npx playwright test -g '系统信息'` 定向验证。
- `npm run verify`：前端构建、全工作区默认 Rust 测试、Playwright；不含显式忽略项。`npm run tauri build` 用于原生打包。
