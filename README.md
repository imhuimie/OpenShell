# OpenShell

OpenShell 是一款基于 Tauri 2、Rust 和 xterm.js 的桌面 SSH 客户端，目标平台为 Windows、macOS 和 Linux。当前以本地使用为主，不需要云账号。

## 功能

- **SSH 终端**：支持密码、私钥和私钥口令，提供交互式远程 PTY、窗口尺寸同步和独立会话标签。首次连接需核对并确认主机指纹，已信任的指纹发生变化时会拒绝连接。
- **本地主机工作区**：主机可分组、添加多个标签、搜索、按标签筛选及切换网格／列表；支持右侧详情和编辑抽屉，点抽屉外取消。已知主机页可查看已信任指纹。
- **密钥库**：可生成 Ed25519、ECDSA P-256 或 RSA 2048，复制公钥并在主机详情中选用。可用口令加密私钥，默认不保存口令；绑定后在连接时输入。私钥和明确选择保存的口令只存入系统凭据库，不回退到明文。
- **会话日志**：默认不落盘。可在连接时选择将本次远端输出保存为本地明文日志，在日志页查找、回看或删除；远端回显可能包含敏感信息。
- **Linux 远端监控**：查看 CPU、内存、进程、系统日志、网卡速率、连接及监听归属。采集通过独立 SSH 通道按需运行，不安装远端 Agent，不自动提权。
- **本机网络诊断**：对当前会话目标进行 DNS 查询、SSH 端口连通性检测、ICMP Ping 和 Trace。TCP 和 ICMP 结果分别显示，不用 Ping 结果判断已认证的 SSH 会话是否在线。
- **SFTP 文件**：从已保存主机的「文件」入口连接，不必打开 SSH 终端。可浏览目录、下载普通文件、查看进度和取消。下载使用系统保存对话框，不覆盖本机已有文件。切换标签不取消下载。

当前版本不包含 SFTP 上传、远程编辑、端口转发、分屏或云同步。

## Windows 下载安装

从 [GitHub Releases](https://github.com/imhuimie/OpenShell/releases) 下载最新 Windows x64 预发行版的 `*_x64-setup.exe`。运行安装包后，从开始菜单打开 OpenShell。此预览包未做代码签名，Windows SmartScreen 可能显示警告；安装前可用 PowerShell 的 `Get-FileHash -Algorithm SHA256` 与 Release 说明核对文件。

新源码构建的 Windows 安装包将应用数据和 WebView2 缓存保存到所选安装目录下的 `data`。前端静态资源嵌入同一目录下的 `openshell.exe`，不会另存到 C 盘。请选择当前账号可写、支持 Windows 访问权限的独立目录（建议 NTFS）。升级前退出旧版；首次启动保留旧文件并复制已有档案和片段。此行为自 `v0.1.2` 起生效。

## 从源码运行

需要 Node.js 22.12+、npm 和 Rust 1.92+，以及当前系统的桌面构建依赖：

- **Debian 系列 Linux**：`build-essential`、`pkg-config`、`libwebkit2gtk-4.1-dev`、`libdbus-1-dev`、`libxdo-dev`。若要保存凭据，还需要可用的 Secret Service；本机 Ping 和 Trace 分别使用系统 `ping` 和 `traceroute`。
- **Windows**：MSVC 构建工具和 WebView2。
- **macOS**：Xcode 命令行工具。

```sh
npm ci
npm run tauri dev
```

运行检查或打包：

```sh
npm run build
cargo test --workspace --locked
npm run tauri build
```

从主机工作区选择主机卡片，或通过搜索栏输入 `user@hostname` 打开右侧连接抽屉。首次出现指纹提示时，应先通过可信渠道核对，再确认连接；连接成功后才显示终端标签。右侧终端工具栏可打开「主机监控」和命令片段。命令片段只能手动复制，不自动执行；系统日志和套接字信息的可用性取决于远端工具及账号权限。

## 验证状态

已在 Debian 12 ARM64 的 WebKitGTK 桌面环境连接真实 OpenSSH，验证指纹核验与变更阻断、`vim` / `tmux`、多标签隔离、复制粘贴、凭据库恢复、监控与终端并行及十会话负载。`v0.1.1` 已通过 Windows x64 构建和工作区测试，且用户实测启动无闪白。`v0.1.2` 加入会话日志、独立密钥、主机标签和独立 SFTP；SFTP 已通过本机 OpenSSH 回环和浏览器模拟测试，原生保存对话框与 Windows 实机下载仍待验收。

中文输入法、运行中的远端 `journald` 权限与跟随、实际 ICMP 丢弃场景及与 Termius 的同机性能对照仍待验证。详见[架构与验收记录](ARCHITECTURE.md)。

## 许可证

[Apache License 2.0](LICENSE)
