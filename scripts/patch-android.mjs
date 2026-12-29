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

// 2. Patch AndroidManifest.xml (portrait lock, network security config, camera/mic/media permissions)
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
if (!manifest.includes('android:networkSecurityConfig="@xml/network_security_config"')) {
  console.error('AndroidManifest.xml is missing expected android:networkSecurityConfig="@xml/network_security_config".');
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
const nscContent = fs.readFileSync(nscPath, 'utf8');
if (!nscContent.includes('cleartextTrafficPermitted="true"')) {
  console.error('network_security_config.xml is missing cleartextTrafficPermitted="true".');
  process.exit(1);
}

fs.writeFileSync(manifestPath, manifest, 'utf8');

// 2. Patch app/build.gradle versionName and versionCode (signing handled cleanly by sign-android-release action)
const gradlePath = 'android/app/build.gradle';
let gradle = fs.readFileSync(gradlePath, 'utf8');

gradle = gradle.replace(/versionCode\s+\d+/, `versionCode ${versionCode}`);
gradle = gradle.replace(/versionName\s+"[^"]+"/, `versionName "${buildVer}"`);

fs.writeFileSync(gradlePath, gradle, 'utf8');
console.log(
  `Patched Android manifest & build.gradle (versionName=${buildVer}, versionCode=${versionCode})`
);
