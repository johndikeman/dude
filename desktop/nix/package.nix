# dude2 desktop package: tauri 2 shell + vendored UI (GSAP, Cartograph).
# wraps the pure rust core from desktop/src-tauri; all runtime config is the
# generated config.json from nix/dude2-desktop.nix.
{
  lib,
  rustPlatform,
  pkg-config,
  wrapGAppsHook4,
  webkitgtk_4_1,
  gtk3,
  libsoup_3,
  openssl,
  nodejs_24,
}:
rustPlatform.buildRustPackage {
  pname = "dude2-desktop";
  version = "0.1.0";
  src = lib.cleanSourceWith {
    src = ../..;
    filter = path: type: !(lib.hasInfix "/desktop/src-tauri/target" (toString path));
  };
  cargoRoot = "desktop/src-tauri";
  buildAndTestSubdir = "desktop/src-tauri";
  cargoLock.lockFile = ../../desktop/src-tauri/Cargo.lock;
  buildFeatures = [ "desktop" ];
  preBuild = ''
    cp desktop/src-tauri/tauri.conf.json desktop/src-tauri/tauri.conf.json.bak
  '';
  nativeBuildInputs = [ pkg-config wrapGAppsHook4 nodejs_24 ];
  buildInputs = [ webkitgtk_4_1 gtk3 libsoup_3 openssl ];
  postInstall = ''
    mkdir -p $out/share/dude2-desktop
    cp -r desktop/ui $out/share/dude2-desktop/ui
  '';
  meta = {
    description = "dude2 desktop/android shell";
    license = lib.licenses.mit;
    mainProgram = "dude2-desktop";
  };
}
