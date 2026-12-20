buildscript {
    repositories {
        google()
        mavenCentral()
    }
    dependencies {
        classpath("com.android.tools.build:gradle:8.11.0")
        // 2.1.x: freeRDPCore's androidx deps ship kotlin-stdlib 2.1 metadata,
        // which the generated 1.9 compiler can't read.
        classpath("org.jetbrains.kotlin:kotlin-gradle-plugin:2.1.20")
    }
}

allprojects {
    repositories {
        google()
        mavenCentral()
    }
}

// freeRDPCore (aFreeRDP's library module) reads these from rootProject.ext —
// the same values aFreeRDP's own root build.gradle defines.
extra["compileApi"] = 36
extra["targetApi"] = 36
extra["minApi"] = 29
extra["toolsVersion"] = "36.0.0"

// freeRDPCore declares no namespace (aFreeRDP's root injects it); do the same
// so its R class stays com.freerdp.freerdpcore.R.
subprojects {
    if (name == "freeRDPCore") {
        pluginManager.withPlugin("com.android.library") {
            extensions.configure<com.android.build.gradle.LibraryExtension>("android") {
                namespace = "com.freerdp.freerdpcore"
            }
        }
    }
}

tasks.register("clean").configure {
    delete("build")
}

