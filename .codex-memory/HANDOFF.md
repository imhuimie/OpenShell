# 接管｜2026-12-20

main 基于 `209ef3e` 整合按标签缩放、专注快捷键、左栏系统信息卡片及独立本地 Shell。入口 web/SystemSummary.tsx、web/local-pane.tsx、src-tauri/src/local.rs、crates/openshell-local。推送前复验生产构建、12 项三视口模拟和 3 项 Linux Bash PTY；上轮 102 项相关模拟、Windows GNU 工作区与 macOS PTY 类型检查通过。

用户暂缓实机。待验证 Windows ConPTY、WSL/Git Bash、macOS、长时间后台和进程树回收。SSH、SFTP、本地进程独立；未经授权不提交、推送或发布。
