# 接管｜2026-12-19

SSH 与 SFTP 保持独立。main 基线 1f860b2，未提交左栏趋势、双击片段和本地补全。入口 web/command-input.tsx、web/session.ts。旧包不含这些改动。先读 PROGRESS.md 并核对 git status -sb。

安装包在 target/x86_64-pc-windows-gnu/release/bundle/nsis/，版本 0.1.6-test.1+1f860b2，未签名；构建目录不随 Git 同步。SHA-256 见 PROGRESS.md。新增 crates/openshell-ssh/tests/loopback.rs 的 Linux inventory 真实采集回环用例已通过。

下一步：需 Windows 测试机和获授权的 Linux 主机，按 ARCHITECTURE.md 的 Windows 验收章节测试，重点核对左栏、PTY 尺寸、断线重连和停止采集。收集系统与 WebView2 版本、复现步骤，不收集凭据。没有授权不发布或推送。
