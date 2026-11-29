{ self }:
{ config, lib, pkgs, ... }:
let
  cfg = config.services.dude-agent;
  pkg = cfg.package;
  pathOption = default: description: lib.mkOption { type = lib.types.str; inherit default description; };
  stateDirs = [
    cfg.configDirectory cfg.workingDirectory cfg.sessionDir cfg.logDir cfg.obsidianDir
    cfg.repliesDir cfg.queueDropDir cfg.presenceDir cfg.exportDir
    (builtins.dirOf cfg.queueDb) (builtins.dirOf cfg.agentsStateFile)
    (builtins.dirOf cfg.discordSessionMap) (builtins.dirOf cfg.watchStateFile)
    (builtins.dirOf cfg.lastRunFile) (builtins.dirOf cfg.logIndexDb)
    (builtins.dirOf cfg.tasksFile) (builtins.dirOf cfg.projectsFile)
  ];
  runtimeEnv = pkgs.writeText "dude-runtime.env" ''
    DUDE2_CONFIG_DIR=${cfg.configDirectory}
    DUDE2_WORKSPACE=${cfg.workingDirectory}
    DUDE2_SESSION_DIR=${cfg.sessionDir}
    DUDE2_OBSIDIAN_DIR=${cfg.obsidianDir}
    DUDE2_QUEUE_DB=${cfg.queueDb}
    DUDE2_AGENTS_STATE_FILE=${cfg.agentsStateFile}
    DUDE2_LOG_DIR=${cfg.logDir}
    DUDE2_DISCORD_SESSION_MAP=${cfg.discordSessionMap}
    DUDE2_WATCH_STATE_FILE=${cfg.watchStateFile}
    DUDE2_LAST_RUN_FILE=${cfg.lastRunFile}
    DUDE2_REPLIES_DIR=${cfg.repliesDir}
    DUDE2_QUEUE_DROP_DIR=${cfg.queueDropDir}
    DUDE2_PRESENCE_DIR=${cfg.presenceDir}
    DUDE2_LOG_INDEX_DB=${cfg.logIndexDb}
    DUDE2_TASKS_FILE=${cfg.tasksFile}
    DUDE2_PROJECTS_FILE=${cfg.projectsFile}
    DUDE2_EXPORT_DIR=${cfg.exportDir}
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
      Unit = { Description = "Obsidian continuous sync (${name})"; After = [ "network.target" ]; StartLimitBurst = 3; StartLimitIntervalSec = "20min"; };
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
  syncServices = lib.optional cfg.obsidianSync.enable (syncService "main" cfg.obsidianSync.vaultPath)
    ++ map (vault: syncService vault.name vault.path) cfg.obsidianSync.extraVaults;
in
{
  options.services.dude-agent = {
    enable = lib.mkEnableOption "dude dispatcher agent";
    package = lib.mkOption { type = lib.types.package; default = self.packages.${pkgs.stdenv.hostPlatform.system}.default; };
    configDirectory = pathOption "${config.home.homeDirectory}/.config/dude2" "primary agent config directory (kept for queue migration).";
    workingDirectory = pathOption "${config.home.homeDirectory}/dude2-workspace" "agent workspace.";
    sessionDir = pathOption "${cfg.configDirectory}/sessions" "pi session root.";
    logDir = pathOption "${cfg.configDirectory}/logs" "run log root.";
    obsidianDir = pathOption "${config.home.homeDirectory}/vault" "main obsidian vault.";
    queueDb = pathOption "${cfg.configDirectory}/queue.db" "input queue database.";
    agentsStateFile = pathOption "${cfg.configDirectory}/agents-state.json" "run registry.";
    discordSessionMap = pathOption "${cfg.configDirectory}/discord-message-sessions.json" "discord session map.";
    watchStateFile = pathOption "${cfg.configDirectory}/watch-state.json" "debounced file watcher state.";
    lastRunFile = pathOption "${cfg.configDirectory}/last-run.json" "last run result.";
    repliesDir = pathOption "${cfg.configDirectory}/replies" "outbound discord reply drops.";
    queueDropDir = pathOption "${cfg.configDirectory}/queue.d" "spawn_run and scheduled queue drops.";
    presenceDir = pathOption "${cfg.configDirectory}/api/presence" "presence note drops.";
    logIndexDb = pathOption "${cfg.logDir}/index.db" "unified log index.";
    exportDir = pathOption "${cfg.logDir}/export" "local log export fallback.";
    tasksFile = pathOption "${cfg.obsidianDir}/ai-tasks.md" "task index watched by the dispatcher.";
    projectsFile = pathOption "${cfg.obsidianDir}/ai-projects-dude2.md" "dude2-only engineering project index.";
    discordTokenRef = lib.mkOption { type = lib.types.str; default = "op://AI/dude 2 discord token/password"; };
    notifyChannelId = lib.mkOption { type = lib.types.str; default = ""; description = "fallback channel for typing and replies from non-discord runs."; };
    openrouterApiKeyRef = lib.mkOption { type = lib.types.str; default = "op://AI/OpenRouter API Key - pi-ovhcloud-vps/credential"; };
    opvarsFile = lib.mkOption { type = lib.types.str; default = "${pkg}/.opvars"; };
    environmentFiles = lib.mkOption { type = lib.types.listOf lib.types.str; default = []; description = "optional 1password service-account environment files."; };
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
      enable = lib.mkOption { type = lib.types.bool; default = true; };
      vaultPath = pathOption cfg.obsidianDir "main vault path.";
      runtimeMaxSec = lib.mkOption { type = lib.types.str; default = "30m"; };
      extraVaults = lib.mkOption {
        default = [];
        type = lib.types.listOf (lib.types.submodule {
          options = { name = lib.mkOption { type = lib.types.str; }; path = lib.mkOption { type = lib.types.str; }; };
        });
      };
    };
    gitUserName = lib.mkOption { type = lib.types.str; default = "dudeagent"; };
    gitUserEmail = lib.mkOption { type = lib.types.str; default = "dude@johnf.art"; };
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
      home.file.".pi/agent/extensions/pi-langfuse-traces.ts".source =
        "${self.packages.${pkgs.stdenv.hostPlatform.system}.extensions}/extensions/pi-langfuse-traces.ts";

      systemd.user.services.dude-dispatch = {
        Unit = { Description = "dude multi-agent dispatcher"; After = [ "network.target" ]; StartLimitBurst = 3; StartLimitIntervalSec = "20min"; };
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

      home.activation.checkDudeServices = lib.hm.dag.entryAfter [ "reloadSystemd" ] ''
        # removing unit files does not stop already-running legacy services.
        for unit in dude-agent-watch.service dude-agent.service dude-agent.timer dude-wait.service dude-wait.timer dude2-dispatch.service dude2-wait.service dude2-wait.timer dude-agent-meal-planner.service dude-agent-meal-planner.timer; do
          /usr/bin/systemctl --user disable --now "$unit" 2>/dev/null || true
        done
        /usr/bin/systemctl --user daemon-reload || true
        /usr/bin/systemctl --user reset-failed dude-dispatch.service || true
        /usr/bin/systemctl --user restart --no-block dude-dispatch.service
        for i in $(seq 1 30); do
          /usr/bin/systemctl --user is-active --quiet dude-dispatch.service && exit 0
          sleep 5
        done
        /usr/bin/systemctl --user status dude-dispatch.service --no-pager -l >&2 || true
        exit 1
      '';
    }
    (lib.mkIf (cfg.purposes != {}) {
      systemd.user.services = lib.mapAttrs' (name: purpose: {
        name = "dude-schedule-${name}";
        value = {
          Unit.Description = "enqueue dude purpose ${name}";
          Service = {
            Type = "simple";
            ExecStart = "${pkg}/bin/dude-dispatch --enqueue-purpose ${lib.strings.escapeShellArg name} --context ${lib.strings.escapeShellArg purpose.context}";
            Environment = commonEnvironment ++ [ "DUDE2_CONFIG_DIR=${cfg.configDirectory}" "DUDE2_QUEUE_DB=${cfg.queueDb}" "DUDE2_LOG_DIR=${cfg.logDir}" ];
          };
        };
      }) cfg.purposes;
      systemd.user.timers = lib.mapAttrs' (name: purpose: {
        name = "dude-schedule-${name}";
        value = { Unit.Description = "schedule dude purpose ${name}"; Timer = { OnCalendar = purpose.interval; Persistent = true; }; Install.WantedBy = [ "timers.target" ]; };
      }) cfg.purposes;
    })
    (lib.mkIf (syncServices != []) { systemd.user.services = builtins.listToAttrs syncServices; })
  ]);
}
