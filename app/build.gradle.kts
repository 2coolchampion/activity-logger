plugins {
    id("com.android.application")
    kotlin("android")
    id("org.jetbrains.kotlin.plugin.compose")
}

val useMavenCentralMirror = providers.environmentVariable("ACTIVITY_LOGGER_ANDROID_CI_MAVEN_MIRROR").orNull == "true"

android {
    namespace = "io.github.twocoolchampion.activitylogger"
    compileSdk = 36

    defaultConfig {
        applicationId = "io.github.twocoolchampion.activitylogger"
        minSdk = 26
        targetSdk = 36
        versionCode = 16
        versionName = "0.6.0"
        buildConfigField("boolean", "ENABLE_CLOUD_SYNC", "true")
    }

    buildTypes {
        create("phoneTest") {
            initWith(getByName("debug"))
            isDebuggable = false
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    testOptions {
        unitTests.isIncludeAndroidResources = true
        unitTests.all {
            val testHome = gradle.gradleUserHomeDir.resolve("robolectric")
            it.doFirst { testHome.mkdirs() }
            it.systemProperty("user.home", testHome.absolutePath)
            val robolectricRepoUrl = if (useMavenCentralMirror) {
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
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    }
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
}
