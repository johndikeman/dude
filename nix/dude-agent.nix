# The module is parameterized by `name` so two implementations can run
# side by side from separate flake inputs (v1 dude on main + dude2 on the
# dude2 branch): each gets its own option path, state dirs, and unit
# names, with zero shared mutable state. john 2026-11-29: keep dude2
# separate from main and run both via the separate flake inputs.
{ self, name ? "dude" }:
{ config, lib, pkgs, ... }:
let
  cfg = config.services."${name}-agent";
  # units this instance replaces and may stop on activation. v1's units
  # for the dude instance, the dead dude2-wait placeholder for dude2.
  # never stops the other implementation's units or the v1 meal-planner.
  legacyUnits =
    if name == "dude"
    then [
      "dude-agent-watch.service" "dude-agent.service" "dude-agent.timer"
      "dude-wait.service" "dude-wait.timer"
    ]
    else [ "dude2-wait.service" "dude2-wait.timer" ];
  pkg = cfg.package;
  pathOption = default: description: lib.mkOption { type = lib.types.str; inherit default description; };
  stateDirs = [
    cfg.configDirectory cfg.workingDirectory cfg.workspacesDir cfg.sessionDir cfg.logDir cfg.obsidianDir
    cfg.repliesDir cfg.queueDropDir cfg.presenceDir cfg.exportDir
    (builtins.dirOf cfg.queueDb) (builtins.dirOf cfg.agentsStateFile)
    (builtins.dirOf cfg.discordSessionMap) (builtins.dirOf cfg.watchStateFile)
    cfg.waitFunctionsDir (builtins.dirOf cfg.waitStateFile)
    (builtins.dirOf cfg.engThreadsFile)
    (builtins.dirOf cfg.lastRunFile) (builtins.dirOf cfg.logIndexDb)
    (builtins.dirOf cfg.tasksFile) (builtins.dirOf cfg.projectsFile)
    (builtins.dirOf cfg.reviewer.reviewDb)
  ];
  runtimeEnv = pkgs.writeText "dude-runtime.env" ''
    DUDE2_CONFIG_DIR=${cfg.configDirectory}
    DUDE2_WORKSPACE=${cfg.workingDirectory}
    DUDE2_WORKSPACES_DIR=${cfg.workspacesDir}
    DUDE2_SESSION_DIR=${cfg.sessionDir}
    DUDE2_OBSIDIAN_DIR=${cfg.obsidianDir}
    DUDE2_QUEUE_DB=${cfg.queueDb}
    DUDE2_AGENTS_STATE_FILE=${cfg.agentsStateFile}
    DUDE2_LOG_DIR=${cfg.logDir}
    DUDE2_DISCORD_SESSION_MAP=${cfg.discordSessionMap}
    DUDE2_WATCH_STATE_FILE=${cfg.watchStateFile}
    DUDE2_WAIT_STATE_FILE=${cfg.waitStateFile}
    DUDE2_WAIT_FUNCTIONS_DIR=${cfg.waitFunctionsDir}
    DUDE2_WAIT_INTERVAL_MS=${toString cfg.waitIntervalMs}
    DUDE2_WAIT_FUNCTIONS_ENABLED=${if cfg.waitFunctionsEnabled then "1" else "0"}
    DUDE2_ENG_THREADS_FILE=${cfg.engThreadsFile}
    DUDE2_LAST_RUN_FILE=${cfg.lastRunFile}
    DUDE2_REPLIES_DIR=${cfg.repliesDir}
    DUDE2_QUEUE_DROP_DIR=${cfg.queueDropDir}
    DUDE2_PRESENCE_DIR=${cfg.presenceDir}
    DUDE2_LOG_INDEX_DB=${cfg.logIndexDb}
    DUDE2_TASKS_FILE=${cfg.tasksFile}
    DUDE2_PROJECTS_FILE=${cfg.projectsFile}
    DUDE2_EXPORT_DIR=${cfg.exportDir}
    DUDE2_REVIEW_DB=${cfg.reviewer.reviewDb}
    DUDE2_REVIEW_PORT=${toString cfg.reviewer.port}
    DUDE2_REVIEW_EXTRA_SESSION_DIRS=${lib.concatStringsSep ":" cfg.reviewer.extraSessionDirs}
    DUDE2_DESKTOP_BRIDGE_PORT=${toString cfg.desktopBridge.port}
    DUDE2_DESKTOP_BRIDGE_TOKEN_FILE=${cfg.desktopBridge.tokenFile}
    DUDE2_DESKTOP_TITLE_MODEL=${cfg.desktopBridge.titleModel}
    DUDE2_MAX_CONCURRENT_RUNS=${toString cfg.maxConcurrentRuns}
    DUDE2_POLL_INTERVAL_MS=${toString cfg.pollIntervalMs}
    DUDE2_FILE_WATCH_ENABLED=${if cfg.fileWatch.enable then "1" else "0"}
    DUDE2_FILE_WATCH_POLL_MS=${toString cfg.fileWatch.pollIntervalMs}
    DUDE2_FILE_QUIET_MS=${toString cfg.fileWatch.quietPeriodMs}
    DUDE2_DISCORD_TOKEN=${cfg.discordTokenRef}
    DUDE2_NOTIFY_CHANNEL_ID=${cfg.notifyChannelId}
    OPENROUTER_API_KEY=${cfg.openrouterApiKeyRef}
  '';
  commonEnvironment = [
    "OBSIDIAN_DIR=${cfg.obsidianDir}"
    "PI_SKILLS=${self.packages.${pkgs.stdenv.hostPlatform.system}.skills}/skills"
    "WEB_BROWSE_BROWSER_BIN=${pkgs.chromium}/bin/chromium"
    "FONTCONFIG_FILE=${self.packages.${pkgs.stdenv.hostPlatform.system}.browser-env}/fonts.conf"
    "PATH=${lib.makeBinPath [ pkgs.git pkgs.gh pkgs.google-cloud-sdk pkgs.nodejs_24 pkgs._1password-cli pkgs.chromium pkgs.coreutils ]}:${pkg}/lib/node_modules/dude-agent/node_modules/.bin:/usr/bin:/bin"
  ];
  obLoginScript = pkgs.writeShellScript "dude-ob-login" ''
    AUTH_TOKEN_FILE="${config.home.homeDirectory}/.config/obsidian-headless/auth_token"
    rm -f "$AUTH_TOKEN_FILE"
    for attempt in 1 2 3; do
      ${pkgs.coreutils}/bin/timeout 30 ${pkgs._1password-cli}/bin/op run --env-file ${cfg.opvarsFile} -- \
        ${pkgs.bash}/bin/bash -c '${pkg}/lib/node_modules/dude-agent/node_modules/.bin/ob login --email="$OB_EMAIL" --password="$OB_PASSWORD"' && exit 0
      [ "$attempt" = 3 ] || ${pkgs.coreutils}/bin/sleep 15
    done
    exit 1
  '';
  syncSetup = name: vaultPath: pkgs.writeShellScript "dude-sync-setup-${lib.strings.sanitizeDerivationName name}" ''
    if ${pkg}/lib/node_modules/dude-agent/node_modules/.bin/ob sync-status --path ${lib.strings.escapeShellArg vaultPath} --json >/dev/null 2>&1; then
      exit 0
    fi
    ${pkgs._1password-cli}/bin/op run --env-file ${cfg.opvarsFile} -- \
      ${pkg}/lib/node_modules/dude-agent/node_modules/.bin/ob sync-setup --vault ${lib.strings.escapeShellArg name} --path ${lib.strings.escapeShellArg vaultPath}
  '';
  syncService = name: vaultPath: {
    name = if name == "main" then "obsidian-sync" else "obsidian-sync-${name}";
    value = {
      # StartLimitIntervalSec = 0 disables systemd's restart-rate limiting.
      # bug (2026-12-08): a disk-full window made the sync daemon fail fast
      # three times, systemd gave up permanently, and john's obsidian-synced
      # checkboxes never landed on the vps for 11h (dude2's watcher had
      # nothing to see). RestartSec still backs off so a broken config can't
      # spin the unit.
      Unit = { Description = "Obsidian continuous sync (${name})"; After = [ "network.target" ]; StartLimitIntervalSec = 0; };
      Service = {
        Type = "simple";
        ExecStartPre = [ "-${obLoginScript}" "-${syncSetup name vaultPath}" ];
        ExecStart = "${pkgs._1password-cli}/bin/op run --env-file ${cfg.opvarsFile} -- ${pkg}/lib/node_modules/dude-agent/node_modules/.bin/ob sync --continuous --path ${lib.strings.escapeShellArg vaultPath}";
        Restart = "always";
        RestartSec = "10s";
        RuntimeMaxSec = cfg.obsidianSync.runtimeMaxSec;
        TimeoutStartSec = "5min";
        EnvironmentFile = cfg.environmentFiles;
      };
      Install.WantedBy = [ "default.target" ];
    };
  };
  # session reviewer (src/dude2/reviewer). DUDE2_REVIEW_TOKEN is read from
  # reviewer.tokenFile at start when set; otherwise auth is tailnet-only.
  # unit is `${name}-reviewer` (i.e. dude2-reviewer.service for the dude2
  # instance) and is reachable only on 127.0.0.1 (tailscale serve, never funnel).
  reviewerScript = pkgs.writeShellScript "${name}-reviewer" ''
    if [ -n ${lib.escapeShellArg cfg.reviewer.tokenFile} ]; then
      export DUDE2_REVIEW_TOKEN="$(cat ${lib.escapeShellArg cfg.reviewer.tokenFile})"
    fi
    exec ${pkg}/bin/dude2-reviewer
  '';
  desktopBridgeScript = pkgs.writeShellScript "${name}-desktop-bridge" ''
    if [ -n ${lib.escapeShellArg cfg.desktopBridge.tokenFile} ]; then
      export DUDE2_DESKTOP_BRIDGE_TOKEN_FILE=${lib.escapeShellArg cfg.desktopBridge.tokenFile}
    fi
    exec ${pkg}/bin/dude2-desktop-bridge
  '';
  syncServices = lib.optional cfg.obsidianSync.enable (syncService "main" cfg.obsidianSync.vaultPath)
    ++ map (vault: syncService vault.name vault.path) cfg.obsidianSync.extraVaults;
in
{
  options.services."${name}-agent" = {
    enable = lib.mkEnableOption "dude dispatcher agent";
    package = lib.mkOption { type = lib.types.package; default = self.packages.${pkgs.stdenv.hostPlatform.system}.default; };
    configDirectory = pathOption "${config.home.homeDirectory}/.config/dude2" "primary agent config directory (kept for queue migration).";
    workingDirectory = pathOption "${config.home.homeDirectory}/dude2-workspace" "legacy/manual agent workspace.";
    workspacesDir = pathOption "${cfg.configDirectory}/workspaces" "per-run workspace pool root (phase 1 parallel play).";
    sessionDir = pathOption "${cfg.configDirectory}/sessions" "pi session root.";
    logDir = pathOption "${cfg.configDirectory}/logs" "run log root.";
    obsidianDir = pathOption "${config.home.homeDirectory}/vault" "main obsidian vault.";
    queueDb = pathOption "${cfg.configDirectory}/queue.db" "input queue database.";
    agentsStateFile = pathOption "${cfg.configDirectory}/agents-state.json" "run registry.";
    discordSessionMap = pathOption "${cfg.configDirectory}/discord-message-sessions.json" "discord session map.";
    watchStateFile = pathOption "${cfg.configDirectory}/watch-state.json" "debounced file watcher state.";
    waitStateFile = pathOption "${cfg.configDirectory}/wait-state.json" "wait-function state cache.";
    waitFunctionsDir = pathOption "${cfg.configDirectory}/wait-functions.d" "user-authored wait-function drop dir.";
    waitIntervalMs = lib.mkOption { type = lib.types.int; default = 900000; description = "how often the dispatcher checks wait functions (default 15m)."; };
    waitFunctionsEnabled = lib.mkOption { type = lib.types.bool; default = true; description = "enable the dispatcher's wait-function loop."; };
    engThreadsFile = pathOption "${cfg.configDirectory}/eng-threads.json" "engineering project -> discord thread registry.";
    lastRunFile = pathOption "${cfg.configDirectory}/last-run.json" "last run result.";
    repliesDir = pathOption "${cfg.configDirectory}/replies" "outbound discord reply drops.";
    queueDropDir = pathOption "${cfg.configDirectory}/queue.d" "spawn_run and scheduled queue drops.";
    presenceDir = pathOption "${cfg.configDirectory}/api/presence" "presence note drops.";
    logIndexDb = pathOption "${cfg.logDir}/index.db" "unified log index.";
    exportDir = pathOption "${cfg.logDir}/export" "local log export fallback.";
    # v1 keeps ai-tasks.md; dude2 gets its own index so the two runtimes
    # never process the same checklist (john 2026-11-29).
    tasksFile = pathOption "${cfg.obsidianDir}/${if name == "dude" then "ai-tasks.md" else "${name}-tasks.md"}" "task index watched by the dispatcher.";
    projectsFile = pathOption "${cfg.obsidianDir}/ai-projects-${name}.md" "per-implementation engineering project index.";
    discordTokenRef = lib.mkOption { type = lib.types.str; default = "op://AI/dude 2 discord token/password"; };
    notifyChannelId = lib.mkOption { type = lib.types.str; default = ""; description = "fallback channel for typing and replies from non-discord runs."; };
    openrouterApiKeyRef = lib.mkOption { type = lib.types.str; default = "op://AI/OpenRouter API Key - pi-ovhcloud-vps/credential"; };
    opvarsFile = lib.mkOption { type = lib.types.str; default = "${pkg}/.opvars"; };
    environmentFiles = lib.mkOption { type = lib.types.listOf lib.types.str; default = []; description = "optional 1password service-account environment files."; };
    # reviewer options — see the nix-rule test: reviewer.enable/port/tokenFile/
    # extraSessionDirs/reviewDb are the declarative surface for the phone UI.
    reviewer = {
      enable = lib.mkOption { type = lib.types.bool; default = true; };
      port = lib.mkOption { type = lib.types.int; default = 4723; };
      tokenFile = lib.mkOption { type = lib.types.str; default = ""; description = "optional file containing DUDE2_REVIEW_TOKEN (empty = tailnet-only)."; };
      # amendment 2026-11-30: v1 import on by default in the UI, labeled v1.
      extraSessionDirs = lib.mkOption { type = lib.types.listOf lib.types.str; default = [ "${config.home.homeDirectory}/.config/dude/sessions" ]; description = "read-only extra session roots (v1); empty disables v1 import."; };
      reviewDb = pathOption "${cfg.configDirectory}/review/review.db" "session reviewer sqlite db.";
    };
    # desktop/android query bridge (src/dude2/desktop). loopback only; the
    # tailnet Caddy /desk/* route is the transport. titleModel is the
    # mega-cheap model used once per new session.
    desktopBridge = {
      enable = lib.mkOption { type = lib.types.bool; default = true; };
      port = lib.mkOption { type = lib.types.int; default = 4725; };
      tokenFile = lib.mkOption { type = lib.types.str; default = ""; description = "optional bearer token file shared with the reviewer."; };
      titleModel = lib.mkOption { type = lib.types.str; default = "openrouter/free"; };
    };
    maxConcurrentRuns = lib.mkOption { type = lib.types.int; default = 3; };
    pollIntervalMs = lib.mkOption { type = lib.types.int; default = 2000; };
    fileWatch = {
      enable = lib.mkOption { type = lib.types.bool; default = true; };
      pollIntervalMs = lib.mkOption { type = lib.types.int; default = 5000; };
      quietPeriodMs = lib.mkOption { type = lib.types.int; default = 420000; };
    };
    purposes = lib.mkOption {
      default = {};
      type = lib.types.attrsOf (lib.types.submodule {
        options = {
          interval = lib.mkOption { type = lib.types.str; };
          context = lib.mkOption { type = lib.types.str; default = ""; };
        };
      });
    };
    obsidianSync = {
      # default off: when both implementations run side by side, v1's module
      # owns the obsidian-sync service; enabling both would collide on the
      # same unit name. flip it on if this instance becomes primary.
      enable = lib.mkOption { type = lib.types.bool; default = false; };
      vaultPath = pathOption cfg.obsidianDir "main vault path.";
      runtimeMaxSec = lib.mkOption { type = lib.types.str; default = "30m"; };
      extraVaults = lib.mkOption {
        default = [];
        type = lib.types.listOf (lib.types.submodule {
          options = { name = lib.mkOption { type = lib.types.str; }; path = lib.mkOption { type = lib.types.str; }; };
        });
      };
    };
    # pi custom model overrides (~/.pi/agent/models.json), managed declaratively.
    # apiKey values support pi's config value syntax: $ENV_VAR interpolation and
    # !command execution, so secrets can stay out of the nix store (pi docs,
    # custom-provider). set on exactly ONE agent instance — v1 and dude2 share
    # the file path; only the instance that owns it should define this option.
    piModelsJson = lib.mkOption {
      type = lib.types.nullOr (lib.types.attrsOf lib.types.unspecified);
      default = null;
      description = "full content of ~/.pi/agent/models.json; null leaves the file unmanaged.";
    };
    gitUserName = lib.mkOption { type = lib.types.str; default = "dudeagent"; };
    gitUserEmail = lib.mkOption { type = lib.types.str; default = "dude@johnf.art"; };
    # compat: the pre-parameterized dude2 module had a separate wait-timer
    # service. the dispatcher now owns the wait-function loop directly; this
    # option stays a no-op so older dotfiles configs still evaluate.
    waitTimer = {
      enable = lib.mkOption { type = lib.types.bool; default = false; description = "compat no-op: the dispatcher owns the wait-function loop."; };
      interval = lib.mkOption { type = lib.types.str; default = "*:0/15"; };
    };
  };

  config = lib.mkIf cfg.enable (lib.mkMerge [
    {
      programs.git = {
        enable = lib.mkDefault true;
        settings.user = { name = lib.mkDefault cfg.gitUserName; email = lib.mkDefault cfg.gitUserEmail; };
        settings.credential.helper = lib.mkDefault "!gh auth git-credential";
      };
      # the dispatcher owns watch-state.json; legacy wait-state rebaselining
      # extensions must not create a second scheduler state tree.
      # mkDefault: v1's module writes the same path from its own extensions
      # package; with both modules imported the plain (higher priority) value wins.
      home.file.".pi/agent/extensions/pi-langfuse-traces.ts".source = lib.mkDefault
        "${self.packages.${pkgs.stdenv.hostPlatform.system}.extensions}/extensions/pi-langfuse-traces.ts";
      # re-baseline watch-state.json at write time for the agent's own edits to
      # the vault indexes (attributed per tool call, see src/dude2/watch-state-sync).
      home.file.".pi/agent/extensions/dude2-watch-state-sync.js".source = lib.mkDefault
        "${self.packages.${pkgs.stdenv.hostPlatform.system}.extensions}/extensions/dude2-watch-state-sync.js";

      # declarative pi model overrides (see piModelsJson option)
    }
    (lib.mkIf (cfg.piModelsJson != null) {
      home.file.".pi/agent/models.json" = {
        text = builtins.toJSON cfg.piModelsJson;
        # own it hard: the instance that declares piModelsJson supersedes any
        # pre-existing runtime-managed overrides (standalone hm has no global
        # backupFileExtension; this avoids activation failure on first deploy)
        force = true;
      };
    })
    {

      systemd.user.services."${name}-dispatch" = {
        Unit = { Description = "${name} multi-agent dispatcher"; After = [ "network.target" ]; StartLimitBurst = 3; StartLimitIntervalSec = "20min"; };
        Service = {
          Type = "simple";
          WorkingDirectory = cfg.workingDirectory;
          ExecStartPre = [ "${pkgs.coreutils}/bin/mkdir -p ${lib.concatStringsSep " " (map lib.strings.escapeShellArg stateDirs)}" ];
          ExecStart = "${pkgs._1password-cli}/bin/op run --env-file ${runtimeEnv} --env-file ${cfg.opvarsFile} -- ${pkg}/bin/dude-dispatch";
          Restart = "always";
          RestartSec = "10s";
          TimeoutStopSec = "30s";
          Environment = commonEnvironment;
          EnvironmentFile = cfg.environmentFiles;
        };
        Install.WantedBy = [ "default.target" ];
      };

      # option name is parameterized so the v1 module's checkDudeServices
      # never collides when both implementations are declared at once.
      home.activation."check${name}Services" = lib.hm.dag.entryAfter [ "reloadSystemd" ] ''
        # removing unit files does not stop already-running legacy services.
        for unit in ${lib.concatStringsSep " " legacyUnits}; do
          /usr/bin/systemctl --user disable --now "$unit" 2>/dev/null || true
        done
        /usr/bin/systemctl --user daemon-reload || true
        /usr/bin/systemctl --user reset-failed "${name}-dispatch.service" || true
        /usr/bin/systemctl --user restart --no-block "${name}-dispatch.service"
        for i in $(seq 1 30); do
          /usr/bin/systemctl --user is-active --quiet "${name}-dispatch.service" && exit 0
          sleep 5
        done
        /usr/bin/systemctl --user status "${name}-dispatch.service" --no-pager -l >&2 || true
        exit 1
      '';
    }
    (lib.mkIf cfg.desktopBridge.enable {
      systemd.user.services."${name}-desktop-bridge" = {
        Unit = { Description = "${name} desktop query bridge"; After = [ "network.target" ]; StartLimitBurst = 3; StartLimitIntervalSec = "20min"; };
        Service = {
          Type = "simple";
          WorkingDirectory = cfg.workingDirectory;
          ExecStart = desktopBridgeScript;
          Restart = "on-failure";
          RestartSec = "5s";
          Environment = commonEnvironment;
          EnvironmentFile = cfg.environmentFiles;
        };
        Install.WantedBy = [ "default.target" ];
      };
    })
    (lib.mkIf cfg.reviewer.enable {
      # dude2-reviewer.service: long-running, localhost-bound, restart-on-failure
      systemd.user.services."${name}-reviewer" = {
        Unit = { Description = "${name} session reviewer"; After = [ "network.target" ]; StartLimitBurst = 3; StartLimitIntervalSec = "20min"; };
        Service = {
          Type = "simple";
          WorkingDirectory = cfg.workingDirectory;
          ExecStartPre = [ "${pkgs.coreutils}/bin/mkdir -p ${lib.strings.escapeShellArg (builtins.dirOf cfg.reviewer.reviewDb)}" ];
          ExecStart = reviewerScript;
          Restart = "on-failure";
          RestartSec = "5s";
          Environment = commonEnvironment;
          EnvironmentFile = cfg.environmentFiles;
        };
        Install.WantedBy = [ "default.target" ];
      };
    })
    (lib.mkIf (cfg.purposes != {}) {
      systemd.user.services = lib.mapAttrs' (p: purpose: {
        name = "${name}-schedule-${p}";
        value = {
          Unit.Description = "enqueue ${name} purpose ${p}";
          Service = {
            Type = "simple";
            ExecStart = "${pkg}/bin/dude-dispatch --enqueue-purpose ${lib.strings.escapeShellArg p} --context ${lib.strings.escapeShellArg purpose.context}";
            Environment = commonEnvironment ++ [ "DUDE2_CONFIG_DIR=${cfg.configDirectory}" "DUDE2_QUEUE_DB=${cfg.queueDb}" "DUDE2_LOG_DIR=${cfg.logDir}" ];
          };
        };
      }) cfg.purposes;
      systemd.user.timers = lib.mapAttrs' (p: purpose: {
        name = "${name}-schedule-${p}";
        value = { Unit.Description = "schedule ${name} purpose ${p}"; Timer = { OnCalendar = purpose.interval; Persistent = true; }; Install.WantedBy = [ "timers.target" ]; };
      }) cfg.purposes;
    })
    (lib.mkIf (syncServices != []) { systemd.user.services = builtins.listToAttrs syncServices; })
  ]);
}
