# 个人自用版 —— 源码归档说明

本分支是 PI-Desktop `0.24.0-beta.1`（Windows x64）的 **个人自用、非官方工作树快照**，
基于上游 <https://github.com/vastsa/PI-Desktop>，保留其 LGPL-3.0 许可。

它不是上游正式版本，不提交给上游 `main`，也不受上游维护者支持。它记录的是生成
`personal-v0.24.0-beta.1-20261128` 预发布安装包所用的源码。

源码在完整生产构建前冻结，构建后再次逐字节核对未变。随后实际安装包被解包比对：
Main、preload、渲染层、完整运行时与重建的 Rust Host 均与验收产物一致；
解包启动和 schema 34 数据保留在合成数据上通过。

## 从哪里看起

- `README.md` —— 个人自用版总览：修复、性能、新增功能与验收范围。
- `PERSONAL-EDITION.md` —— 发布说明与验收明细。
- `source-changes/` —— 91 个变更源码文件，逐字节来自冻结源码；是变更归档，不是完整仓库。
- `verification/` —— 验收回执、合并源码差异与构建脚本。
- `personal-edition/upstream-workflows/` —— 上游工作流定义仅作参考，故意放在
  `.github/workflows/` 之外，因此推送本归档分支不会触发上游发布、镜像或付费 Agent 自动化。

## 构建基线

冻结源码基于上游提交 `e92827e111774bdf9deea034055ff25950246941`，
**并包含该工作树原有的供应商并发改动**。干净的 Git HEAD 不是比较基线。
生成安装包的是隔离构建目录，不是这个 Git 检出；详见
`verification/v24-full-source-freeze.json` 与 `v24-full-frozen-source.diff`。

## 验证边界

Rust Host 有全量结果（1363 通过、0 失败、1 个既有真实市场授权用例忽略）。
Node / Desktop 结果覆盖所列针对性选择集，不代表跑完上游全部测试。
未验证：真实供应商调用、需授权的真实市场用例、覆盖安装正在运行的应用、温度改善。

验证全程使用合成配置与本地夹具，未读取真实配置、会话、附件、设置或凭据。
本构建保留本机代理依赖 `G:/pi/pi-masquerade-lite/inject/register.mjs`，
使用安装包时需要保留这份代理安装。

## 许可

上游 PI-Desktop 使用 LGPL-3.0。本快照保留上游 `LICENSE` 与署名。
发布与安全说明见 `PERSONAL-EDITION.md`。
