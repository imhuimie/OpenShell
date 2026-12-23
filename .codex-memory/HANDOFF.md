# 接管｜2026-12-23

基线 3bdc874（SSH 四跳与 SFTP 跳板）。本次提交实现已存主机 SOCKS5、HTTP CONNECT 和代理加跳板。入口 crates/openshell-ssh/src/proxy.rs、src-tauri/src/{hosts,bridge,sftp,trust}.rs、web/{hosts,main,sftp}.tsx。代理仅在链首，不回落直连，未启用自动重连或本机目标诊断。

本轮生产构建、三视口模拟、Linux 回环、隔离凭据/信任和 Windows GNU 类型检查通过。原生凭据库、WebView、外部网络未验，用户暂缓实机。下一步可评估端口转发差距，未授权不执行；不得自动提交、推送或发布。
