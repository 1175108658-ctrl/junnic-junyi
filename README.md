# Jun易·源 iPhone（Capacitor 壳）

Jun易·源 桌面 Electron 应用的 iPhone 移植壳。`www/` 是 Stage 1 产出的手机版 Web 包
（源头在上层目录 `~/workspace/junyi-mobile/www/`，本目录内为副本），Capacitor 只负责把它包成 iOS 应用。

- appId：`com.junnic.junyi`
- 显示名：`Jun易·源`
- 图标：`resources/icon.png`（1024×1024，由桌面版 `junyi-source.ico` 的 256×256 最大帧放大转换）

## 打包

GitHub Actions 工作流 `.github/workflows/build-ipa.yml`（手动触发或 push）：
在 macos runner 上 `cap add ios` + 同步 + 生成图标资产 + 无签名 xcodebuild，
产物为未签名 IPA（artifact 名 `junyi-unsigned-ipa`），之后走 SideStore 签名安装。
