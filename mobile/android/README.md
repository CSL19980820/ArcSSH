# ArcSSH Android 原生壳工程

本目录为 ArcSSH 的标准 Android Gradle 工程，可直接用 **Android Studio** 打开，或在 **GitHub Actions Ubuntu Runner**（自带 JDK 17、Android SDK 与 NDK）中自动编译产出可安装的 `.apk`。

## 架构概览

ArcSSH Android 端采用「**Kotlin 原生极薄壳 + 嵌入式 Go Core 回环服务 + 内嵌 `frontend/dist`**」架构（核心与界面复用率 92%+）：

1. **嵌入式 Go Core（`libarcsshcore.so`）**：由仓库 `cmd/arcssh-mobilecore`（封装 `pkg/mobilecore`）通过 Android NDK `go build -buildmode=c-shared` 编译，复用桌面端全部 SSH/PTY/SFTP/监控/加密与存储引擎，在进程内监听随机回环端口 `127.0.0.1:<port>`，并通过 256-bit 随机启动令牌与 `HttpOnly; SameSite=Strict` 会话 Cookie 防止本机其它 App 访问。
2. **极薄 JNI C 胶水（`libarcssh_jni.so`）**：位于 `app/src/main/cpp/`，采用 `dlopen("libarcsshcore.so")` 动态绑定 4 个 C 导出符号（`ArcSSHStart`、`ArcSSHStop`、`ArcSSHActiveSessions`、`ArcSSHFreeString`），强制开启 Android 15+ 16 KB 页对齐（`-Wl,-z,max-page-size=16384`），并在每次返回前安全释放 C 堆字符串，零内存泄漏。
3. **Kotlin 原生能力层（`com.arcssh.mobile`）**：
   - `MasterKeyStore.kt`：使用 `AndroidKeyStore` 硬件 `AES/GCM/NoPadding` 封装 32 字节主密钥，密文存入私有配置，仅在内存中解封为 hex 注入 Go Core，零明文落盘。
   - `CoreNative.kt`：线程安全单例，负责前端静态资产指纹增量解压至私有目录、启动/停止 Go Core、查询活跃会话数与回环断开全部会话。
   - `SshSessionForegroundService.kt`：Android 14/15 `dataSync` 规范前台保活服务，每 5 秒轮询活跃会话数，活跃期间常驻低优先级通知并支持一键「断开全部」，会话归零自动 `stopSelf()`。
   - `MainActivity.kt`：Edge-to-Edge 全屏、系统栏深浅色同步、`WindowInsets` 软键盘安全区适配、AndroidX WebView（严格仅放行本地回环端口防劫持）、文件上传选择器、携带 Cookie 流式下载至 `Downloads/ArcSSH`、`window.ArcSSHAndroid` JSBridge 与防误退保护。

## 前置构建环境

- **JDK 17**（与 AGP 8.7.3 / Gradle 8.11.1 匹配）
- **Android SDK**：`platforms;android-35`、`build-tools;35.0.0`、`cmake;3.22.1`
- **Android NDK**：推荐 r28+（原生 16 KB 页对齐）；若使用 r27，请设置 `CGO_LDFLAGS="-Wl,-z,max-page-size=16384"`
- **Go 1.24+**（与仓库 `go.mod` 一致）与 **Node.js 22 + pnpm**（构建 `frontend/dist`）

## 构建步骤

### 1. 构建前端静态资源

在仓库根目录执行：

```bash
pnpm --dir frontend install --frozen-lockfile
pnpm --dir frontend build
```

Gradle 的 `syncFrontendAssets` 任务会在 `preBuild` 阶段自动将 `../../frontend/dist` 同步打包到 APK 的 `assets/web/` 中并生成 SHA-256 指纹文件（也支持通过 `-ParcsshFrontendDist=<路径>` 覆盖，或直接预置到 `app/src/main/assets/web/`）。

### 2. 编译 Go Core 共享库（`libarcsshcore.so`）

按目标 ABI 将 `cmd/arcssh-mobilecore` 编译为 `c-shared` 动态库并放到 `app/src/main/jniLibs/<abi>/libarcsshcore.so`（示例为 `arm64-v8a`）：

```bash
NDK_BIN="$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin"
mkdir -p mobile/android/app/src/main/jniLibs/arm64-v8a

CGO_ENABLED=1 \
GOOS=android \
GOARCH=arm64 \
CC="$NDK_BIN/aarch64-linux-android26-clang" \
CGO_LDFLAGS="-Wl,-z,max-page-size=16384" \
go build -buildmode=c-shared -trimpath -ldflags="-s -w" \
  -o mobile/android/app/src/main/jniLibs/arm64-v8a/libarcsshcore.so \
  ./cmd/arcssh-mobilecore
```

> 若仓库根目录下已提供一键脚本 `scripts/build-android-apk.sh`，建议直接运行该脚本自动完成多 ABI 编译、16 KB 页对齐校验与 APK 打包。

### 3. 编译 Android APK

```bash
cd mobile/android

# 若本地使用系统安装的 Gradle（或 CI 通过 gradle/actions/setup-gradle 自动准备 8.11.1）：
gradle assembleDebug
gradle assembleRelease

# 可选参数：
#   -ParcsshVersion=1.0.0          覆盖根目录 VERSION 文件
#   -ParcsshVersionCode=10000      覆盖自动计算的 versionCode
#   -ParcsshAbis=arm64-v8a         仅编译单个 ABI 加快构建
```

在 Android Studio 中直接打开 `mobile/android` 目录即可自动按 `gradle/wrapper/gradle-wrapper.properties` 拉取 Gradle `8.11.1` 并完成同步。

## Release 签名环境变量

正式签名配置完全通过环境变量驱动（严禁将 `.jks` / `.keystore` 或密码提交到 Git）：

| 环境变量 | 说明 |
| :--- | :--- |
| `ANDROID_KEYSTORE_PATH` | Keystore 文件路径（`.jks` / `.keystore`） |
| `ANDROID_KEYSTORE_PASSWORD` | Keystore 密码 |
| `ANDROID_KEY_ALIAS` | 签名密钥别名 |
| `ANDROID_KEY_PASSWORD` | 签名密钥密码 |

当以上 4 项均配置且文件存在时，`assembleRelease` 自动启用正式 V1+V2+V3 签名；缺失任意一项时，自动回退为 `debug` 签名并打印日志提示，确保社区自编产物仍可直接安装测试。

## 版本号自动同步规则

- `versionName`：默认读取仓库根目录 `VERSION` 文件（如 `1.0.0`），自动去除首尾空白及 `v` 前缀。
- `versionCode`：按 `MAJOR * 10000 + MINOR * 100 + PATCH` 自动计算（例如 `1.0.0` → `10000`，`1.2.3` → `10203`）。

## 安全说明

- `res/xml/network_security_config.xml` 默认全局禁止明文 HTTP（`cleartextTrafficPermitted="false"`），**仅对 `127.0.0.1` 与 `localhost` 放行本地回环**。
- `AndroidManifest.xml` 显式关闭 `android:allowBackup="false"`，防止设备云备份外泄加密配置。
- `MainActivity` 仅允许 `127.0.0.1` / `localhost` 且端口匹配当前 Go Core 的 URL 在 WebView 内加载，外部链接全部交由系统浏览器打开，且下载监听严格校验回环来源，绝不将本地会话 Cookie 发送给外部地址。
