pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        if (providers.environmentVariable("ACTIVITY_LOGGER_ANDROID_CI_MAVEN_MIRROR").orNull == "true") {
            exclusiveContent {
                forRepository { maven("https://maven-central.storage-download.googleapis.com/maven2/") }
                filter { includeVersion("org.robolectric", "nativeruntime-dist-compat", "1.0.18") }
            }
        }
        mavenCentral()
    }
}

rootProject.name = "ActivityLogger"
include(":app")
