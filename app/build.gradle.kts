import com.android.build.api.variant.BuildConfigField

plugins {
    id("com.android.application")
    kotlin("android")
    id("org.jetbrains.kotlin.plugin.compose")
}

val fixtureSyncUpgradeFrom = providers.gradleProperty("fixtureSyncUpgradeFrom").isPresent
val releaseStagingRehearsal = providers.gradleProperty("releaseStagingRehearsal").orNull == "true"
val handsetRehearsalTest = providers.gradleProperty("handsetRehearsalTest").orNull == "true"

android {
    namespace = "io.github.twocoolchampion.activitylogger"
    compileSdk = 36

    defaultConfig {
        applicationId = "io.github.twocoolchampion.activitylogger"
        minSdk = 26
        targetSdk = 36
        versionCode = 13
        versionName = "0.6.0"
        testInstrumentationRunner = "io.github.twocoolchampion.activitylogger.RestoreProbeInstrumentation"
        buildConfigField("boolean", "ENABLE_FIXTURE_SYNC", "false")
        buildConfigField("int", "FIXTURE_SYNC_VERSION", "2")
        buildConfigField("boolean", "ENABLE_FIXTURE_MIGRATION", "false")
        buildConfigField("boolean", "ENABLE_REPLACEMENT_ENROLLMENT", "false")
        buildConfigField("boolean", "ENABLE_RELEASE_STAGING_REHEARSAL", "false")
        buildConfigField("boolean", "ENABLE_HANDSET_REHEARSAL", "false")
        manifestPlaceholders["releaseStagingRehearsal"] = "false"
    }

    sourceSets.named("test") { resources.srcDir("src/main/assets/migration-fixture") }

    buildTypes {
        getByName("debug") {
            buildConfigField("boolean", "ENABLE_FIXTURE_SYNC", "true")
            buildConfigField("boolean", "ENABLE_RELEASE_STAGING_REHEARSAL", releaseStagingRehearsal.toString())
            manifestPlaceholders["releaseStagingRehearsal"] = releaseStagingRehearsal.toString()
            buildConfigField("boolean", "ENABLE_REPLACEMENT_ENROLLMENT", "true")
            buildConfigField("boolean", "ENABLE_FIXTURE_MIGRATION", "true")
        }
        create("phoneTest") {
            initWith(getByName("debug"))
            isDebuggable = false
            buildConfigField("boolean", "ENABLE_RELEASE_STAGING_REHEARSAL", "false")
            manifestPlaceholders["releaseStagingRehearsal"] = "false"
            isMinifyEnabled = true
            isShrinkResources = true
            buildConfigField("boolean", "ENABLE_FIXTURE_MIGRATION", "true")
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
        }
        create("handsetRehearsal") {
            applicationIdSuffix = ".rehearsal"
            versionNameSuffix = "-rehearsal"
            isDebuggable = false
            signingConfig = signingConfigs.getByName("debug")
            buildConfigField("boolean", "ENABLE_RELEASE_STAGING_REHEARSAL", "true")
            buildConfigField("boolean", "ENABLE_HANDSET_REHEARSAL", "true")
        }
    }
    sourceSets.named("phoneTest") { manifest.srcFile("src/debug/AndroidManifest.xml") }
    if (handsetRehearsalTest) testBuildType = "handsetRehearsal"

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    testOptions {
        unitTests.all {
            val testHome = gradle.gradleUserHomeDir.resolve("robolectric")
            it.doFirst { testHome.mkdirs() }
            it.systemProperty("user.home", testHome.absolutePath)
            it.systemProperty("robolectric.dependency.repo.url", "https://repo.maven.apache.org/maven2")
        }
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }
}

androidComponents {
    onVariants(selector().withBuildType("debug")) { variant ->
        // The connected fixture installs this APK before the usual debug APK on the same device.
        if (fixtureSyncUpgradeFrom) {
            checkNotNull(variant.buildConfigFields).put("FIXTURE_SYNC_VERSION", BuildConfigField("int", "1", null))
            variant.outputs.forEach { output -> output.versionCode.set(output.versionCode.get() - 1) }
        }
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
}
