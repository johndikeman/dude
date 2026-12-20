# prebuilt dude2 desktop binary.
#
# john hates building rust locally, so CI compiles the tauri app and publishes
# the self-contained `nix bundle` (arx) executable as a GitHub release asset.
# this derivation installs that executable so `home-manager switch` just
# downloads it instead of running cargo.
#
# `prebuilt` is desktop/prebuilt.json, written by
# .github/workflows/desktop-build.yml after a successful build:
#   { "rev": "<source sha>", "tag": "desktop-<hash>", "hash": "sha256-..." }
# the release tag is derived from the *content* hash, so the file and the
# asset can never disagree.
{
  lib,
  runCommand,
  fetchurl,
  prebuilt ? null,
}:

let
  arx = fetchurl {
    url = "https://github.com/johndikeman/dude/releases/download/${prebuilt.tag}/dude2-desktop-arx";
    hash = prebuilt.hash;
    name = "dude2-desktop-arx";
    # fetchurl defaults to mode 0444, and buildEnv only links *executable*
    # files from a package's bin/ into the profile. without this the release
    # asset is silently dropped from PATH and `dude2-desktop` looks uninstalled.
    executable = true;
  };

  # keep evaluation working before CI has published a binary: instead of
  # throwing at eval time (which would break `nix flake show`), emit a
  # derivation whose build fails with a readable message.
  missing = prebuilt == null;
in
runCommand "dude2-desktop-bin${lib.optionalString (!missing) "-${prebuilt.rev}"}" {
  meta = {
    description = "dude2 desktop client (prebuilt, no local rust build)";
    license = lib.licenses.mit;
    mainProgram = "dude2-desktop";
    platforms = [ "x86_64-linux" ];
  };
  passthru = { inherit missing; } // lib.optionalAttrs (!missing) { inherit (prebuilt) rev hash tag; };
} (
  if missing then
    ''
      echo "dude2-desktop-bin: desktop/prebuilt.json is missing." >&2
      echo "CI publishes it after the first successful 'Build desktop binary' run." >&2
      echo "until then use the source build: nix build .#dude2-desktop" >&2
      exit 1
    ''
  else
    ''
      mkdir -p $out/bin
      # symlink instead of copy: fetchurl already put the 450MB bundle in the
      # store, and arx runs fine through a symlink (it resolves /proc/self/exe).
      ln -s ${arx} $out/bin/dude2-desktop
    ''
)
