plugins {
    id("com.android.application") version "8.12.0"
    id("org.jetbrains.kotlin.android") version "2.1.20"
    id("org.jetbrains.kotlin.plugin.compose") version "2.1.20"
    id("com.google.gms.google-services") version "4.4.4" apply false
}

if (file("google-services.json").exists()) apply(plugin = "com.google.gms.google-services")

android {
    namespace = "sh.opentab"
    compileSdk = 36
    defaultConfig {
        applicationId = "sh.opentab"
        minSdk = 26
        targetSdk = 36
        versionCode = providers.gradleProperty("buildNumber").orElse("9").get().toInt()
        versionName = providers.gradleProperty("releaseVersion").orElse("0.0.9").get()
        val server = providers.gradleProperty("openTabServer").orElse("https://opentab.sh").get()
        buildConfigField("String", "SERVER", "\"$server\"")
    }
    buildFeatures { compose = true; buildConfig = true }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

kotlin { jvmToolchain(17) }

dependencies {
    implementation(platform("androidx.compose:compose-bom:2025.05.01"))
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-core")
    implementation("androidx.activity:activity-compose:1.10.1")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.9.1")
    implementation("androidx.fragment:fragment:1.8.9")
    implementation("androidx.browser:browser:1.8.0")
    implementation("com.google.firebase:firebase-messaging:25.0.1")
    implementation("org.bouncycastle:bcprov-jdk18on:1.87")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-play-services:1.10.2")
    testImplementation("junit:junit:4.13.2")
}
