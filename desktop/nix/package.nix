# dude2 desktop package: tauri 2 shell + vendored UI (GSAP, Cartograph).
# wraps the pure rust core from desktop/src-tauri; all runtime config is the
# generated config.json from nix/dude2-desktop.nix.
#
# selfContainedGraphics: build the variant that goes into the prebuilt arx.
# `nix bundle` runs the app under nix-user-chroot, which bind-mounts the bundle's
# own /nix over the host store. anything pointing at host store paths (the NixOS
# /etc/fonts symlink, /run/opengl-driver) then dangles, so webkit cannot load an
# EGL vendor ("Could not create default EGL display: EGL_BAD_PARAMETER") and GTK
# cannot find fontconfig. this variant bundles mesa + fontconfig and points the
# wrapper at those copies. the plain source build keeps using host GL (so it
# still picks up nvidia/vendor drivers on a normal NixOS install).
{
  lib,
  rustPlatform,
  pkg-config,
  wrapGAppsHook4,
  webkitgtk_4_1,
  gtk3,
  libsoup_3,
  openssl,
  cacert,
  nodejs_24,
  mesa,
  fontconfig,
  selfContainedGraphics ? false,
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
  buildInputs = [ webkitgtk_4_1 gtk3 libsoup_3 openssl cacert ]
    ++ lib.optionals selfContainedGraphics [ mesa fontconfig ];
  preFixup = ''
    # the arx is built on ubuntu, where openssl defaults to
    # /etc/ssl/certs/ca-certificates.crt. nixos uses ca-bundle.crt, and the
    # host /etc symlink points into the *host* store, which arx's chroot hides.
    # ship cacert in the bundle and point openssl at that immutable copy.
    gappsWrapperArgs+=(
      --set SSL_CERT_FILE "${cacert}/etc/ssl/certs/ca-bundle.crt"
      --set NIX_SSL_CERT_FILE "${cacert}/etc/ssl/certs/ca-bundle.crt"
    )
  '' + lib.optionalString selfContainedGraphics ''
    gappsWrapperArgs+=(
      --set FONTCONFIG_FILE "${fontconfig.out}/etc/fonts/fonts.conf"
      --set FONTCONFIG_PATH "${fontconfig.out}/etc/fonts"
      --set __EGL_VENDOR_LIBRARY_FILENAMES "${mesa}/share/glvnd/egl_vendor.d/50_mesa.json"
      --set LIBGL_DRIVERS_PATH "${mesa}/lib/dri"
      # libgbm (separate mesa-libgbm output) is built with a default backend
      # dir of /run/opengl-driver/lib/gbm, which dangles inside the bundle.
      # without this webkit's gbm_create_device() returns ENOENT and reports
      # it as a confusing "Failed to create GBM device for DRM node: <node>".
      --set GBM_BACKENDS_PATH "${mesa}/lib/gbm"
    )
  '';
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
