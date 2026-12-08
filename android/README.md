# we-can-find · Android App

原生 Kotlin + WebView 轻壳 Android 客户端（R8 瘦身后 Release APK 仅约 **2.4 MB**），默认直连在线版 `https://we-can-find.gaomuxipian.com`（支持在 App 内切换任意自托管地址）。

## 核心特性
- **真实手机文件夹直连（SAF）**：通过 Android 官方 `ACTION_OPEN_DOCUMENT_TREE` 持久化授权，重启 App 不丢权限；目录格式与电脑端 100% 一致，支持数据线互拷、**ZIP 一键导出与智能合并导入**，以及搭配 Syncthing / FolderSync / 坚果云自动双向同步。
- **内置安卓伴侣引擎（零双份维护）**：Gradle 构建前自动同步 `../companion-extension/background.js` 与 `manifest.json`，通过 `chrome_shim.js` + 无 CORS `OkHttp` 代理（含 `HttpOnly` Cookie）+ 底层桌面视口隐藏 WebView 池（≤2 并发防 OOM），支持知乎 / 小红书 / B站 / YouTube / 抖音及任意自定义站点助采。
- **内置安全登录与验证码人工接管页**：拦截第三方 App 跳转 Scheme，提供一键「移动/电脑 UA 切换」、一键保存当前页二维码截图到相册、以及「✓ 已登录·同步」按钮。
- **后台保活 & 硬件指纹解锁 & 系统分享**：检索/流式推演期间自动启用前台保活服务（结束后自动关闭）；可选 `BiometricPrompt` + `AndroidKeystore` 硬件级指纹快捷解锁二次密码；支持拍照/多文件上传、导出分享到微信/QQ，以及从其他 App「分享到 we-can-find」。

## 本地编译
```bash
# 1. 配置 Android SDK 路径（已写入 .gitignore，勿提交）
echo "sdk.dir=C\\:\\\\Users\\\\<YOUR_USER>\\\\AppData\\\\Local\\\\Android\\\\Sdk" > local.properties

# 2. （可选）配置正式 Release 签名（复制 keystore.properties.example 为 keystore.properties）
#    若未配置，将自动回退 debug 签名构建

# 3. 编译 Debug 与 Release APK（自动同步 ../companion-extension/）
./gradlew assembleDebug assembleRelease
```

输出路径：
- Debug APK：`app/build/outputs/apk/debug/app-debug.apk`
- Release APK：`app/build/outputs/apk/release/app-release.apk`
