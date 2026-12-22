# 接管｜2026-12-22

main 基线 5ee14ed。未提交两轮改动均需保留：主机迁移、批量管理与快速连接；本轮工作区 1–4 屏模板、管理与快速切换、标签颜色。入口 web/workspace-templates.tsx、main.tsx、session-tab.tsx、command-palette.tsx。模板沿用 openshell.splitTemplates，缺连接不自动创建。已同步架构和说明。

本轮生产构建与 36 项三视口 Chromium 模拟通过。上轮主机解析 8 项、模拟 45 项通过。用户暂缓实机，真实凭据库、多会话、Windows ConPTY、macOS、长期后台和进程树回收待验。下一项建议快捷键自定义，未授权不执行；不自行提交、推送或发布。
