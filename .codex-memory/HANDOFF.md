# 接管｜2026-12-23

main 7ce8c8f，SSH 最多四跳和本轮 SFTP 已存跳板均在本地，未提交。入口 web/hosts.tsx、main.tsx、sftp.tsx、src-tauri/src/{hosts,bridge,sftp,trust}.rs、crates/openshell-ssh/src/sftp.rs。仍只引用直接父档案，依次手动连接；SFTP 独立认证，不沿用临时跳板，不回落直连。

本轮生产构建、三视口定向模拟、Linux 两跳 OpenSSH SFTP 回环（含上传中断）、隔离存储/信任/取消、Windows GNU 工作区含测试类型检查通过。未验原生 WebView、系统凭据库及外部跳板，用户暂缓实机。下阶段可评估上游代理，须另获授权；不自动提交或发布。
