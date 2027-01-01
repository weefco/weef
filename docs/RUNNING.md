# Running weef on a machine

For whoever keeps runs going: what happens when a driver dies, a timer that takes care of it, runs that start runs, and the exit codes. The first steps are in the [README](../README.md).

## When a driver dies

An agent, a command and a check outlive the driver that started them. A run whose driver has died is `interrupted` in `weef list`: nothing moves it until somebody asks. `weef wait` or `weef amend` on it starts a new driver, which takes up the same agents and commands, and nothing is lost.

Nobody is told of an `interrupted` run: the news of a run is told by its driver, and that one is dead. `weef tick` closes that gap. It looks at every run, starts a driver for each one that is running or interrupted and has none, and for a day also for each one whose `atWork` names what could not be ended, and prints how many runs are going and which it started:

```sh
weef tick
{"going":1,"started":["20261229-004336-box-65f1de"]}
```

`weef tick` does this once and exits. It needs a timer to run on its own, one that calls it every minute. Nothing of weef installs one. A systemd user timer for the login of the owner of the runs:

```sh
mkdir -p ~/.config/systemd/user
cat > ~/.config/systemd/user/weef-tick.service <<'EOF'
[Unit]
Description=weef tick: restart the drivers of runs that lost one

[Service]
Type=oneshot
ExecStart=/usr/bin/env weef tick
EOF
cat > ~/.config/systemd/user/weef-tick.timer <<'EOF'
[Unit]
Description=weef tick every minute

[Timer]
OnCalendar=*-*-* *:*:00
AccuracySec=1s
Persistent=true

[Install]
WantedBy=timers.target
EOF
systemctl --user daemon-reload
systemctl --user enable --now weef-tick.timer
```

On macOS, a launchd agent for the login of the owner does the same:

```sh
mkdir -p ~/Library/LaunchAgents
cat > ~/Library/LaunchAgents/dev.weef.tick.plist <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>dev.weef.tick</string>
  <key>ProgramArguments</key>
  <array><string>/usr/bin/env</string><string>weef</string><string>tick</string></array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
  </dict>
  <key>StartInterval</key><integer>60</integer>
  <key>RunAtLoad</key><true/>
</dict>
</plist>
EOF
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.weef.tick.plist
```

`launchd` does not read a shell profile, so the `PATH` of the timer is the one in its plist: list there the folder that holds `weef`, and the one that holds `bun`, which runs it (the shebang of `weef` asks `env` for `bun`). `which weef` and `which bun` say those two folders. Without systemd or launchd, a line in `crontab -e` does the same: `* * * * * weef tick`. All three need `weef` on the `PATH` of the timer, and the `WEEF_HOME` of the runs when it is not `~/.weef`.

## Agents that call weef from inside a run

An agent of a run may call weef itself, with the `WEEF_HOME` it was started with or one of its own. An agent may not stop, kill, amend, retry or release the run it works for, nor one above it in the chain of runs that started it; weef refuses with `own_run`. These guards stop accidents and careless graphs. An agent has a shell and can take `WEEF_RUN` out of its environment, so they are no sandbox.

## Exit codes of the command

`weef --help` lists every verb, what each is for and the exit codes; `weef <verb> --help` shows the words and options of one verb.

| Code | What it means |
|---|---|
| 0 | it did what it says, or the run is done, partial or held |
| 1 | the run ended otherwise |
| 2 | refused |
| 3 | the run did not take it |
| 4 | nothing has carried it out yet |

A refusal is one JSON object on stdout, `{"refused": {"errorType": "…", "error": "…", …}}`, and nothing on stderr. `weef drive` is weef's own: what it refuses stays one line, `weef: …`, on stderr.
