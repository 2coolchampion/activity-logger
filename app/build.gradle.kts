plugins {
    id("com.android.application")
    kotlin("android")
    id("org.jetbrains.kotlin.plugin.compose")
    id("com.ncorti.ktfmt.gradle") version "0.22.0"
    id("io.gitlab.arturbosch.detekt") version "1.23.8"
}

val useMavenCentralMirror =
    providers.environmentVariable("ACTIVITY_LOGGER_ANDROID_CI_MAVEN_MIRROR").orNull == "true"

android {
    namespace = "io.github.twocoolchampion.activitylogger"
    compileSdk = 36

    defaultConfig {
        applicationId = "io.github.twocoolchampion.activitylogger"
        minSdk = 26
        targetSdk = 36
        versionCode = 17
        versionName = "0.7.0"
        buildConfigField("boolean", "ENABLE_CLOUD_SYNC", "true")
    }

    buildTypes {
        create("phoneTest") {
            initWith(getByName("debug"))
            isDebuggable = false
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    lint { abortOnError = true }

    testOptions {
        unitTests.isIncludeAndroidResources = true
        unitTests.all {
            val testHome = gradle.gradleUserHomeDir.resolve("robolectric")
            it.doFirst { testHome.mkdirs() }
            it.systemProperty("user.home", testHome.absolutePath)
            val robolectricRepoUrl =
                if (useMavenCentralMirror) {
                    "https://maven-central.storage-download.googleapis.com/maven2"
                } else {
                    "https://repo.maven.apache.org/maven2"
                }
            it.systemProperty("robolectric.dependency.repo.url", robolectricRepoUrl)
        }
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }
}

kotlin {
    jvmToolchain(21)
    compilerOptions { jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17) }
}

ktfmt { kotlinLangStyle() }

detekt {
    buildUponDefaultConfig = true
    config.setFrom(rootProject.file("config/detekt/detekt.yml"))
    baseline = rootProject.file("config/detekt/detekt-baseline.xml")
}

dependencies {
    implementation(platform("androidx.compose:compose-bom:2025.10.01"))
    implementation("androidx.activity:activity-compose:1.11.0")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.core:core-ktx:1.17.0")
    implementation("androidx.glance:glance-appwidget:1.1.1")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.9.4")
    implementation("androidx.media3:media3-exoplayer:1.8.0")
    implementation("androidx.work:work-runtime:2.7.1")
    implementation("com.google.android.gms:play-services-auth:21.4.0")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.robolectric:robolectric:4.16.1")
    testImplementation("androidx.compose.ui:ui-test-junit4")
    testImplementation("com.lemonappdev:konsist:0.17.3")
    // Make the lexer available at compile time. Konsist provides it at runtime.
    testCompileOnly("org.jetbrains.kotlin:kotlin-compiler-embeddable:2.0.20")

    detektPlugins("io.nlopez.compose.rules:detekt:0.4.23")
}
