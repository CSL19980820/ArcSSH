import java.io.File
import java.security.MessageDigest

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

fun resolveVersionName(): String {
    val propVer = (findProperty("arcsshVersion") as? String)?.trim()
    if (!propVer.isNullOrEmpty()) {
        return propVer.removePrefix("v")
    }
    val versionFile = rootProject.projectDir.resolve("../../VERSION")
    if (versionFile.isFile) {
        val text = versionFile.readText(Charsets.UTF_8).trim().removePrefix("v")
        if (text.isNotEmpty()) {
            return text
        }
    }
    return "0.13.0"
}

fun computeVersionCode(versionName: String): Int {
    val propCode = (findProperty("arcsshVersionCode") as? String)?.trim()?.toIntOrNull()
    if (propCode != null && propCode > 0) {
        return propCode
    }
    val match = Regex("""^(\d+)\.(\d+)\.(\d+)""").find(versionName)
    if (match != null) {
        val major = match.groupValues[1].toIntOrNull() ?: 1
        val minor = match.groupValues[2].toIntOrNull() ?: 0
        val patch = match.groupValues[3].toIntOrNull() ?: 0
        return (major * 10000 + minor * 100 + patch).coerceAtLeast(1)
    }
    return 1000
}

fun resolveAbis(): List<String> {
    val raw = (findProperty("arcsshAbis") as? String)?.trim()
        ?.takeIf { it.isNotEmpty() }
        ?: System.getenv("ANDROID_ABIS")?.trim()
    if (!raw.isNullOrEmpty()) {
        val list = raw.split(",").map { it.trim() }.filter { it.isNotEmpty() }
        if (list.isNotEmpty()) {
            return list
        }
    }
    return listOf("arm64-v8a", "armeabi-v7a", "x86_64")
}

fun resolveInstalledNdkVersion(): String? {
    val ndkHome = System.getenv("ANDROID_NDK_HOME")?.trim()?.takeIf { it.isNotEmpty() }
        ?: System.getenv("ANDROID_NDK_ROOT")?.trim()?.takeIf { it.isNotEmpty() }
        ?: return null
    val dir = File(ndkHome)
    val name = dir.name
    return if (dir.isDirectory && Regex("""^\d+\.\d+\.\d+$""").matches(name)) name else null
}

val resolvedVersionName = resolveVersionName()
val resolvedVersionCode = computeVersionCode(resolvedVersionName)
val resolvedAbis = resolveAbis()
val resolvedNdkVersion = resolveInstalledNdkVersion()

val generatedWebAssetsRoot = layout.buildDirectory.dir("generated/arcsshWebAssets")
val frontendDistDir: File = run {
    val overridePath = (findProperty("arcsshFrontendDist") as? String)?.trim()
    if (!overridePath.isNullOrEmpty()) {
        file(overridePath)
    } else {
        rootProject.projectDir.resolve("../../frontend/dist")
    }
}

val syncFrontendAssets by tasks.registering {
    group = "arcssh"
    description = "Sync built frontend/dist static assets into APK assets/web directory."

    val manualWebIndex = file("src/main/assets/web/index.html")
    val outRoot = generatedWebAssetsRoot.get().asFile
    val outWebDir = File(outRoot, "web")

    inputs.property("versionName", resolvedVersionName)
    inputs.property("manualAssetsPresent", manualWebIndex.isFile)
    if (frontendDistDir.isDirectory) {
        inputs.dir(frontendDistDir)
    }
    outputs.dir(outRoot)

    doLast {
        if (outRoot.exists()) {
            outRoot.deleteRecursively()
        }
        if (manualWebIndex.isFile) {
            logger.lifecycle("[ArcSSH] Using pre-populated src/main/assets/web/; skipping auto-sync from frontend/dist.")
            return@doLast
        }
        if (!frontendDistDir.isDirectory || !File(frontendDistDir, "index.html").isFile) {
            logger.warn(
                "[ArcSSH] frontend/dist not found at ${frontendDistDir.absolutePath}. " +
                    "Run 'pnpm --dir frontend build' before assembling a runnable APK."
            )
            return@doLast
        }

        outWebDir.mkdirs()
        val digest = MessageDigest.getInstance("SHA-256")
        digest.update(resolvedVersionName.toByteArray(Charsets.UTF_8))

        val files = frontendDistDir.walkTopDown()
            .filter { it.isFile }
            .sortedBy { it.relativeTo(frontendDistDir).invariantSeparatorsPath }
            .toList()

        for (srcFile in files) {
            val relPath = srcFile.relativeTo(frontendDistDir).invariantSeparatorsPath
            val dstFile = File(outWebDir, relPath)
            dstFile.parentFile?.mkdirs()
            srcFile.copyTo(dstFile, overwrite = true)

            digest.update(relPath.toByteArray(Charsets.UTF_8))
            digest.update(srcFile.readBytes())
        }

        val fingerprint = digest.digest().joinToString("") { "%02x".format(it) }
        File(outWebDir, ".arcssh-assets.sha256").writeText(fingerprint, Charsets.UTF_8)
        logger.lifecycle("[ArcSSH] Synced ${files.size} frontend assets into ${outWebDir.absolutePath} (sha256=${fingerprint.take(12)}).")
    }
}

val keystorePath = System.getenv("ANDROID_KEYSTORE_PATH")?.trim().orEmpty()
val keystorePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD").orEmpty()
val keyAliasEnv = System.getenv("ANDROID_KEY_ALIAS")?.trim().orEmpty()
val keyPasswordEnv = System.getenv("ANDROID_KEY_PASSWORD").orEmpty()
val hasReleaseKeystore = keystorePath.isNotEmpty() &&
    File(keystorePath).isFile &&
    keystorePassword.isNotEmpty() &&
    keyAliasEnv.isNotEmpty() &&
    keyPasswordEnv.isNotEmpty()

android {
    namespace = "com.arcssh.mobile"
    compileSdk = 35
    if (resolvedNdkVersion != null) {
        ndkVersion = resolvedNdkVersion
    }

    defaultConfig {
        applicationId = "com.arcssh.mobile"
        minSdk = 26
        targetSdk = 35
        versionCode = resolvedVersionCode
        versionName = resolvedVersionName

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"

        ndk {
            abiFilters += resolvedAbis
        }

        externalNativeBuild {
            cmake {
                arguments += listOf(
                    "-DANDROID_STL=none",
                    "-DANDROID_SUPPORT_FLEXIBLE_PAGE_SIZES=ON"
                )
                cFlags += listOf(
                    "-Wall",
                    "-Wextra",
                    "-O2"
                )
            }
        }
    }

    sourceSets {
        getByName("main") {
            assets.srcDir(generatedWebAssetsRoot)
        }
    }

    externalNativeBuild {
        cmake {
            path = file("src/main/cpp/CMakeLists.txt")
            version = "3.22.1"
        }
    }

    signingConfigs {
        if (hasReleaseKeystore) {
            create("release") {
                storeFile = file(keystorePath)
                storePassword = keystorePassword
                keyAlias = keyAliasEnv
                keyPassword = keyPasswordEnv
                enableV1Signing = true
                enableV2Signing = true
                enableV3Signing = true
            }
        }
    }

    buildTypes {
        debug {
            applicationIdSuffix = ".debug"
            versionNameSuffix = "-debug"
            isDebuggable = true
        }
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
            signingConfig = if (hasReleaseKeystore) {
                signingConfigs.getByName("release")
            } else {
                logger.warn(
                    "[ArcSSH] ANDROID_KEYSTORE_* environment variables are incomplete or missing; " +
                        "falling back to debug signing config for release build."
                )
                signingConfigs.getByName("debug")
            }
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    buildFeatures {
        buildConfig = true
    }

    packaging {
        jniLibs {
            // Required for Android 15+ 16 KB page-size alignment of embedded .so libraries.
            useLegacyPackaging = false
        }
        resources {
            excludes += setOf(
                "/META-INF/{AL2.0,LGPL2.1}",
                "/META-INF/DEPENDENCIES"
            )
        }
    }

    lint {
        abortOnError = false
        checkReleaseBuilds = false
    }
}

tasks.named("preBuild") {
    dependsOn(syncFrontendAssets)
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.activity:activity-ktx:1.9.3")
    implementation("androidx.webkit:webkit:1.12.1")
    implementation("com.google.android.material:material:1.12.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")

    testImplementation("junit:junit:4.13.2")
}
