import fs from 'node:fs';

const buildVer = process.env.BUILD_VER;
const versionCode = process.env.VERSION_CODE;

if (!buildVer || !versionCode || !/^\d+$/.test(versionCode)) {
  console.error('BUILD_VER and numeric VERSION_CODE env vars are required.');
  process.exit(1);
}

// 1. Generate res/xml/network_security_config.xml for scoped transport security.
// Note: Android XML `<domain-config>` does not support RFC1918 CIDR wildcards (e.g. 192.168.*.*),
// so cleartext LAN pairing to arbitrary user router IPs requires base cleartextTrafficPermitted="true".
// We still lock TLS trust anchors strictly to system CAs (no user-installed certificate trust).
const nscDir = 'android/app/src/main/res/xml';
const nscPath = `${nscDir}/network_security_config.xml`;
fs.mkdirSync(nscDir, { recursive: true });
fs.writeFileSync(
  nscPath,
  `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
    <base-config cleartextTrafficPermitted="true">
        <trust-anchors>
            <certificates src="system" />
        </trust-anchors>
    </base-config>
    <domain-config cleartextTrafficPermitted="true">
        <domain includeSubdomains="false">localhost</domain>
        <domain includeSubdomains="false">127.0.0.1</domain>
    </domain-config>
</network-security-config>
`,
  'utf8'
);

// 2. Patch AndroidManifest.xml (portrait lock, cleartext + network security config, camera/mic/media permissions)
const manifestPath = 'android/app/src/main/AndroidManifest.xml';
let manifest = fs.readFileSync(manifestPath, 'utf8');

manifest = manifest.replace(/\s*android:usesCleartextTraffic="(?:true|false)"/g, '');
if (!manifest.includes('android:networkSecurityConfig')) {
  const before = manifest;
  manifest = manifest.replace(
    /<application(?=[\s>])/,
    '<application\n        android:networkSecurityConfig="@xml/network_security_config"'
  );
  if (manifest === before) {
    console.error('Failed to locate <application> tag in AndroidManifest.xml to apply networkSecurityConfig.');
    process.exit(1);
  }
}
if (!manifest.includes('android:usesCleartextTraffic=')) {
  const before = manifest;
  manifest = manifest.replace(
    /<application(?=[\s>])/,
    '<application\n        android:usesCleartextTraffic="true"'
  );
  if (manifest === before) {
    console.error('Failed to locate <application> tag in AndroidManifest.xml to apply usesCleartextTraffic.');
    process.exit(1);
  }
}
if (!manifest.includes('android:networkSecurityConfig="@xml/network_security_config"')) {
  console.error('AndroidManifest.xml is missing expected android:networkSecurityConfig="@xml/network_security_config".');
  process.exit(1);
}
if (!manifest.includes('android:usesCleartextTraffic="true"')) {
  console.error('AndroidManifest.xml is missing expected android:usesCleartextTraffic="true".');
  process.exit(1);
}
if (!manifest.includes('android:screenOrientation')) {
  manifest = manifest.replace(
    /android:name="\.MainActivity"/,
    'android:name=".MainActivity"\n            android:screenOrientation="portrait"'
  );
}

const permissions = [
  'android.permission.INTERNET',
  'android.permission.ACCESS_NETWORK_STATE',
  'android.permission.ACCESS_WIFI_STATE',
  'android.permission.ACCESS_LOCAL_NETWORK',
  'android.permission.CAMERA',
  'android.permission.RECORD_AUDIO',
  'android.permission.READ_MEDIA_VIDEO',
  'android.permission.READ_MEDIA_IMAGES',
];

for (const perm of permissions) {
  const tag = `<uses-permission android:name="${perm}" />`;
  if (!manifest.includes(perm)) {
    manifest = manifest.replace('</manifest>', `    ${tag}\n</manifest>`);
  }
}

// Legacy Android <= 12 (API 32) media access compatibility without broad storage permission on API 33+.
if (!manifest.includes('android.permission.READ_EXTERNAL_STORAGE')) {
  manifest = manifest.replace(
    '</manifest>',
    '    <uses-permission android:name="android.permission.READ_EXTERNAL_STORAGE" android:maxSdkVersion="32" />\n</manifest>'
  );
}

// Allow installation on devices without a camera while still supporting QR scanning where present.
if (!manifest.includes('android.hardware.camera')) {
  manifest = manifest.replace(
    '</manifest>',
    '    <uses-feature android:name="android.hardware.camera" android:required="false" />\n</manifest>'
  );
}

if (!manifest.includes('android.permission.INTERNET')) {
  console.error('AndroidManifest.xml is missing android.permission.INTERNET after patching.');
  process.exit(1);
}
if (!manifest.includes('android.permission.ACCESS_LOCAL_NETWORK')) {
  console.error('AndroidManifest.xml is missing android.permission.ACCESS_LOCAL_NETWORK after patching.');
  process.exit(1);
}
const nscContent = fs.readFileSync(nscPath, 'utf8');
if (!nscContent.includes('cleartextTrafficPermitted="true"')) {
  console.error('network_security_config.xml is missing cleartextTrafficPermitted="true".');
  process.exit(1);
}

fs.writeFileSync(manifestPath, manifest, 'utf8');

// 3. Copy native OkHttp Capacitor plugin into android/app/src/main/java/com/vjexa/app/
const pluginSrc = 'android-plugin/VjexaNativeRemotePlugin.java';
const javaAppDir = 'android/app/src/main/java/com/vjexa/app';
const pluginDst = `${javaAppDir}/VjexaNativeRemotePlugin.java`;
if (!fs.existsSync(pluginSrc)) {
  console.error(`Missing native plugin source: ${pluginSrc}`);
  process.exit(1);
}
fs.mkdirSync(javaAppDir, { recursive: true });
fs.copyFileSync(pluginSrc, pluginDst);
if (!fs.existsSync(pluginDst)) {
  console.error(`Failed to copy native plugin to ${pluginDst}`);
  process.exit(1);
}

// 4. Register VjexaNativeRemotePlugin.class in MainActivity.java before super.onCreate()
const mainActivityPath = `${javaAppDir}/MainActivity.java`;
if (!fs.existsSync(mainActivityPath)) {
  console.error(`Missing MainActivity.java at ${mainActivityPath}`);
  process.exit(1);
}
let mainActivity = fs.readFileSync(mainActivityPath, 'utf8');
if (!mainActivity.includes('registerPlugin(VjexaNativeRemotePlugin.class)')) {
  if (!mainActivity.includes('import android.os.Bundle;')) {
    if (/import com\.getcapacitor\.BridgeActivity;/.test(mainActivity)) {
      mainActivity = mainActivity.replace(
        'import com.getcapacitor.BridgeActivity;',
        'import android.os.Bundle;\nimport com.getcapacitor.BridgeActivity;'
      );
    } else {
      console.error('Failed to add Bundle import to MainActivity.java.');
      process.exit(1);
    }
  }

  if (/super\.onCreate\s*\(\s*savedInstanceState\s*\)\s*;/.test(mainActivity)) {
    mainActivity = mainActivity.replace(
      /super\.onCreate\s*\(\s*savedInstanceState\s*\)\s*;/,
      'registerPlugin(VjexaNativeRemotePlugin.class);\n        super.onCreate(savedInstanceState);'
    );
  } else if (/public\s+class\s+MainActivity\s+extends\s+BridgeActivity\s*\{\s*\}/.test(mainActivity)) {
    mainActivity = mainActivity.replace(
      /public\s+class\s+MainActivity\s+extends\s+BridgeActivity\s*\{\s*\}/,
      `public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(VjexaNativeRemotePlugin.class);
        super.onCreate(savedInstanceState);
    }
}`
    );
  } else {
    console.error('Unable to patch MainActivity.java to register VjexaNativeRemotePlugin.class.');
    process.exit(1);
  }

  if (!mainActivity.includes('registerPlugin(VjexaNativeRemotePlugin.class)')) {
    console.error('MainActivity.java patching verification failed.');
    process.exit(1);
  }
  fs.writeFileSync(mainActivityPath, mainActivity, 'utf8');
}

// 5. Patch app/build.gradle versionName, versionCode, and OkHttp dependency idempotently
const gradlePath = 'android/app/build.gradle';
let gradle = fs.readFileSync(gradlePath, 'utf8');

gradle = gradle.replace(/versionCode\s+\d+/, `versionCode ${versionCode}`);
gradle = gradle.replace(/versionName\s+"[^"]+"/, `versionName "${buildVer}"`);

const okhttpDep = 'com.squareup.okhttp3:okhttp:4.12.0';
if (!gradle.includes('com.squareup.okhttp3:okhttp:')) {
  const before = gradle;
  gradle = gradle.replace(
    /dependencies\s*\{/,
    `dependencies {\n    implementation "${okhttpDep}"`
  );
  if (gradle === before) {
    console.error('Failed to locate dependencies { block in android/app/build.gradle to add OkHttp.');
    process.exit(1);
  }
}
if (!gradle.includes('com.squareup.okhttp3:okhttp:')) {
  console.error('android/app/build.gradle is missing OkHttp dependency after patching.');
  process.exit(1);
}

fs.writeFileSync(gradlePath, gradle, 'utf8');
console.log(
  `Patched Android manifest, native remote plugin, MainActivity & build.gradle (versionName=${buildVer}, versionCode=${versionCode})`
);
