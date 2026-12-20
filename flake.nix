{
  description = "A self-improving AI agent based on pi-coding-agent";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    flake-utils.url = "github:numtide/flake-utils";
    home-manager.url = "github:nix-community/home-manager";
    home-manager.inputs.nixpkgs.follows = "nixpkgs";
  };

  outputs =
    {
      self,
      nixpkgs,
      flake-utils,
      home-manager,
    }:
    let
      eachSystem = flake-utils.lib.eachDefaultSystem (
        system:
        let
          pkgs = import nixpkgs {
            inherit system;
            config.allowUnfree = true;
            config.android_sdk.accept_license = true;
          };
          browserEnv = [
            "FONTCONFIG_FILE=${self.packages.${pkgs.stdenv.hostPlatform.system}.browser-env}/fonts.conf"
          ];
          # revision baked into the store path for session version stamping;
          # dirtyRev is already a full hash with a -dirty suffix.
          sourceRev = self.rev or (self.dirtyRev or "unknown");
          sourceShortRev = self.shortRev or "unknown";
        in
        {
          # pi-gemini-batch is packaged separately because a github: dependency
          # in package-lock.json makes fetchNpmDeps panic ("non-git dependencies
          # should have associated integrity"). We build it here from a pinned
          # github revision and splice it into dude-agent's node_modules below.
          packages.pi-gemini-batch = pkgs.buildNpmPackage.override { nodejs = pkgs.nodejs_24; } {
            pname = "pi-gemini-batch";
            version = "0.1.0";
            src = pkgs.fetchFromGitHub {
              owner = "dudeagent";
              repo = "pi-gemini-batch";
              rev = "b78fe1351a42601c5f316f16c5ed61d3a2ca8a23";
              hash = "sha256-1ATJgHLX+a5ME2R2nguC9U8YIck7e8xHVyxPlVS0SM0=";
            };
            npmDepsHash = "sha256-2NmNOJiquUueqZu1JTODHTGfPcxzguVS5kopDwV7sjM=";
            npmDepsFetcherVersion = 2;
            dontNpmBuild = true;
          };

          packages.default = pkgs.buildNpmPackage.override { nodejs = pkgs.nodejs_24; } {
            pname = "dude-agent";
            version = "0.1.0";
            src = ./.;
            npmDepsHash = "sha256-FWI6WBQSmtr71D+GWvpDGTG1KmEQ55rls3Vmu326M4I=";
            npmDepsFetcherVersion = 2;
            dontNpmBuild = true;
            postInstall = ''
              cp .opvars $out/.opvars
              # bake the flake revision into the store path: a fetchFromGitHub
              # source has no .git, but every session file needs to name the
              # dude version that produced it (src/dude2/version.js).
              printf '{"rev":"%s","shortRev":"%s","source":"flake"}\n' \
                "${sourceRev}" "${sourceShortRev}" \
                > $out/lib/node_modules/dude-agent/.dude-version.json
              mkdir -p $out/lib/node_modules/dude-agent/node_modules
              ln -sfn ${self.packages.${pkgs.stdenv.hostPlatform.system}.pi-gemini-batch}/lib/node_modules/pi-gemini-batch \
                $out/lib/node_modules/dude-agent/node_modules/pi-gemini-batch
              cp -r wait-functions $out/wait-functions
            '';
          };

          packages.skills = pkgs.stdenv.mkDerivation {
            pname = "dude-skills";
            version = "0.1.0";
            src = ./.pi/skills;
            buildInputs = [
              pkgs.nodejs_24
              pkgs.coreutils
            ];
            nativeBuildInputs = [ pkgs.makeWrapper ];
            phases = [
              "unpackPhase"
              "buildPhase"
              "installPhase"
            ];
            buildPhase = ''
              # Install npm dependencies for skills that have package.json
              find $src -maxdepth 2 -name "package.json" -type f | while read pkg; do
                skill_dir=$(dirname "$pkg")
                if [ -f "$skill_dir/package-lock.json" ]; then
                  echo "Installing locked npm dependencies for $skill_dir..."
                  (cd "$skill_dir" && npm ci --prefer-offline --no-audit --progress=false 2>/dev/null || true)
                else
                  echo "Installing npm dependencies for $skill_dir (no lockfile)..."
                  (cd "$skill_dir" && npm install --prefer-offline --no-audit --progress=false 2>/dev/null || true)
                fi
              done
            '';
            installPhase = ''
              mkdir -p $out/skills
              cp -r * $out/skills/
            '';
          };

          # Bundled pi agent extensions (langfuse traces, wait-state sync).
          # Installed declaratively by the homeManagerModule into
          # ~/.pi/agent/extensions/. The extension files must be self-contained
          # (they live outside the dude package, so relative imports into the
          # repo's src/ or wait-functions/ won't resolve) — hence ai-tasks.js is
          # vendored as ai-tasks-deps.js.
          # Extension files are also exposed as a passthru attrset
          # (name -> source path) so consumers can enumerate them without
          # evaluating the build (e.g. to map them into ~/.pi/agent/extensions/).
          packages.extensions = pkgs.stdenv.mkDerivation {
            pname = "dude-agent-extensions";
            version = "0.1.0";
            src = ./.;
            phases = [ "installPhase" ];
            installPhase = ''
              mkdir -p $out/extensions
              cp ${./src/langfuse/pi-langfuse-traces.ts} $out/extensions/pi-langfuse-traces.ts
              cp ${./src/wait-runner/tasks-wait-state-sync.ts} $out/extensions/tasks-wait-state-sync.ts
              cp ${./src/wait-runner/tasks-wait-state.js} $out/extensions/tasks-wait-state.js
              cp ${./src/dude2/watch-state-sync.js} $out/extensions/dude2-watch-state-sync.js
            '';
            passthru.extensions = {
              "pi-langfuse-traces.ts" = ./src/langfuse/pi-langfuse-traces.ts;
              "tasks-wait-state-sync.ts" = ./src/wait-runner/tasks-wait-state-sync.ts;
              "tasks-wait-state.js" = ./src/wait-runner/tasks-wait-state.js;
              "dude2-watch-state-sync.js" = ./src/dude2/watch-state-sync.js;
            };
          };

          # Chromium needs a fontconfig config + at least one font, otherwise its
          # renderer aborts in Skia (SkFontMgr_FontConfigInterface "Not implemented")
          # on any real page. On non-NixOS hosts there is no /etc/fonts, so we ship
          # our own fonts.conf and point FONTCONFIG_FILE at it.
          packages.browser-env = pkgs.runCommand "browser-env" { } ''
            mkdir -p $out
            cat > $out/fonts.conf <<EOF
            <?xml version="1.0"?>
            <!DOCTYPE fontconfig SYSTEM "fonts.dtd">
            <fontconfig>
              <dir>${pkgs.dejavu_fonts}/share/fonts</dir>
              <dir>${pkgs.noto-fonts}/share/fonts</dir>
              <cachedir>/tmp/fontconfig-cache</cachedir>
            </fontconfig>
            EOF
          '';

          # dude2: same codebase, dispatcher-centric multi-agent runtime.
          # lives on the dude2 branch until merge (dotfiles imports
          # github:johndikeman/dude/dude2 directly — no ?dir= subflake).
          packages.dude2 = self.packages.${pkgs.stdenv.hostPlatform.system}.default;
          # desktop/android client assets + package (src/dude2/desktop bridge
          # deploys through nix/dude-agent.nix below).
          packages.cartograph-font = pkgs.stdenv.mkDerivation {
            pname = "cartograph-font";
            version = "0.1.0";
            src = ./desktop/ui/fonts;
            installPhase = ''
              mkdir -p $out/share/fonts
              cp -r . $out/share/fonts/cartograph
            '';
          };

          packages.dude2-desktop-ui = pkgs.runCommand "dude2-desktop-ui" { } ''
            mkdir -p $out
            cp -r ${./desktop/ui} $out/ui
            cp ${self.packages.${pkgs.stdenv.hostPlatform.system}.cartograph-font}/share/fonts/cartograph/cartograph.otf $out/ui/fonts/cartograph.otf
          '';

          packages.dude2-desktop = pkgs.callPackage ./desktop/nix/package.nix { };

          # variant that goes into the CI `nix bundle` (prebuilt arx). bundles
          # its own mesa/fontconfig because nix-user-chroot hides the host /nix
          # store from the extracted bundle, which otherwise breaks EGL/fonts.
          packages.dude2-desktop-bundled = pkgs.callPackage ./desktop/nix/package.nix {
            selfContainedGraphics = true;
          };

          # prebuilt desktop binary: CI (desktop-build.yml) compiles + bundles
          # the app, publishes `dude2-desktop-arx` as a GitHub release asset,
          # and commits desktop/prebuilt.json here. this package downloads that
          # asset, so `home-manager switch` with programs.dude2Desktop.usePrebuilt
          # never runs cargo. no local rust build.
          packages.dude2-desktop-bin = pkgs.callPackage ./desktop/nix/prebuilt.nix {
            prebuilt =
              if builtins.pathExists ./desktop/prebuilt.json then
                builtins.fromJSON (builtins.readFile ./desktop/prebuilt.json)
              else
                null;
          };

          packages.dude2-android = pkgs.callPackage ./desktop/nix/android.nix {
            inherit (pkgs) androidenv jdk17 nodejs_24 rustPlatform;
          };

          # the mocked e2e UAT harness (us5): `nix run .#e2e` runs the full
          # node test suite incl. the elite mocked end-to-end tests against
          # the real built binaries. pass/fail verdict = exit code.
          apps.e2e = {
            type = "app";
            program = "${pkgs.writeShellScript "dude2-e2e" ''
              set -euo pipefail
              export PI_SESSION_DIR="$PWD/.e2e-sessions"
              exec ${pkgs.nodejs_24}/bin/node --test test/dude2-*.js
            ''}";
          };

          # Home Manager module for the dude2 dispatcher spine. Mirrors
          # services.dude-agent but prefixes every unit name
          # with dude2- and points all state paths at the dude2 config dir
          # (zero shared mutable state with v1; see src/dude2/config.js —
          # every path is env-configurable and this module is the source of
          # truth for those values).

          devShells.default = pkgs.mkShell {
            buildInputs = with pkgs; [
              nodejs_24
              git
              gh
              google-cloud-sdk
              _1password-cli
              chromium
            ];
            shellHook = ''
              export PATH=$PWD/node_modules/.bin:$PATH
              export PI_SKILLS=${self.packages.${system}.skills}/skills
              export WEB_BROWSE_BROWSER_BIN=${pkgs.chromium}/bin/chromium
            '';
            inherit browserEnv;
          };
        }
      );
    in
    eachSystem
    // rec {
      # parameterized module: both implementations run side by side from
      # separate dotfiles flake inputs (john 2026-11-29: keep dude2 branch
      # separate from main). dude-agent here is the dude2-branch default;
      # dude2-agent re-exports the same spine under its own option path,
      # state dirs, and unit names so it coexists with v1's dude-agent.
      homeManagerModules = rec {
        dude-agent = import ./nix/dude-agent.nix { inherit self; name = "dude"; };
        dude2-agent = import ./nix/dude-agent.nix { inherit self; name = "dude2"; };
        dude2-desktop = import ./nix/dude2-desktop.nix { inherit self; };
        default = dude2-agent;
      };
    };
}
