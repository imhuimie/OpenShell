# 接管｜2026-12-19

基线 `a10274f`。`feature/vps-recovery` 承接本地三四屏和放大还原，增加四屏模板、按标签选择的直连安全重连和状态增强。当前提交及远端分支用 Git 核对。入口 web/main.tsx、web/recovery.tsx、web/workspace-templates.tsx。SSH 与 SFTP 独立；不重放输入，不继承日志或转发。

旧 Windows 包 `0.1.6-test.1+1f860b2` 不含以上改动。下一步需新构建、Windows 测试机和获授权的 Linux 主机，按 ARCHITECTURE.md 核对 PTY、输入法、断网恢复、指纹阻止、停止采集与四屏隔离。收集环境与复现步骤，不收集凭据。未经另行授权不发布安装包。
