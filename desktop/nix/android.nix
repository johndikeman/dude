# dude2 android package scaffold. the committed tauri android project is built
# with the pinned SDK/NDK; unsigned apk by default (john's phone uses sideload
# or adb install -r). optional signing is wired through gradle in the dotfiles
# module, never checked in.
{
  lib,
  stdenv,
  nodejs_24,
  jdk17,
  gradle,
  androidenv,
  rustPlatform,
}:
let
  android = androidenv.composeAndroidPackages {
    platformVersions = [ "34" ];
    buildToolsVersions = [ "34.0.0" ];
    includeNDK = false;
    includeCmake = false;
    cmdLineToolsVersion = "13.0";
    includeEmulator = false;
  };
in
stdenv.mkDerivation {
  pname = "dude2-android";
  version = "0.1.0";
  src = ../..;
  nativeBuildInputs = [ nodejs_24 jdk17 gradle ];
  ANDROID_HOME = "${android.androidsdk}/libexec/android-sdk";
  buildPhase = ''
    runHook preBuild
    cd desktop/src-tauri/gen/android
    mkdir -p app/src/main/assets
    rm -rf app/src/main/assets/ui
    cp -r ../../ui app/src/main/assets/ui
    # the checked-in project is the source of truth; gradle comes from nix so
    # the build is offline/reproducible (no downloaded wrapper).
    gradle assembleDebug -x lint --no-daemon
    runHook postBuild
  '';
  installPhase = ''
    runHook preInstall
    mkdir -p $out
    cp app/build/outputs/apk/debug/*.apk $out/dude2-android-debug.apk
    runHook postInstall
  '';
  meta = {
    description = "dude2 android apk (unsigned debug by default)";
    license = lib.licenses.mit;
  };
}
