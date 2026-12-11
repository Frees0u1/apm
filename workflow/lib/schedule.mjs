// Scheduled jobs: launchd (macOS), systemd user timers (Linux), a printed cron line elsewhere.
// Every unit sets PATH explicitly: schedulers start with a minimal PATH that lacks node, gh and agent CLIs.
import { execFileSync } from "node:child_process";
import { ignore } from "../../shared/ignore.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const JOBS = { report: ["report"], audit: ["audit"] };

const which = (cmd) => {
  try {
    return execFileSync("sh", ["-c", 'command -v "$1"', "_", cmd], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
};

// The directories of every tool the jobs call, then the system defaults; duplicates removed, order kept.
export function jobPath(tools, resolve = which) {
  const dirs = tools.map(resolve).filter(Boolean).map((p) => path.dirname(p));
  return [...new Set([...dirs, "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"])].join(":");
}

export const unitName = (slug, job) => `apm-flow.${slug.replace(/[^\w.-]/g, "-")}.${job}`;
const xml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// spec: { name, program: [abs paths and args], cwd, pathEnv, intervalMinutes, logFile }
export function renderLaunchd(spec) {
  const args = spec.program.map((a) => `    <string>${xml(a)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(spec.name)}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>WorkingDirectory</key>
  <string>${xml(spec.cwd)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xml(spec.pathEnv)}</string>
  </dict>
  <key>StartInterval</key>
  <integer>${spec.intervalMinutes * 60}</integer>
  <key>StandardOutPath</key>
  <string>${xml(spec.logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(spec.logFile)}</string>
</dict>
</plist>
`;
}

const quoteSystemd = (a) => (/[\s"\\]/.test(a) ? `"${a.replace(/(["\\])/g, "\\$1")}"` : a);
export function renderSystemd(spec) {
  return {
    service: `[Unit]
Description=APM workflow job ${spec.name}

[Service]
Type=oneshot
WorkingDirectory=${spec.cwd}
Environment=PATH=${spec.pathEnv}
ExecStart=${spec.program.map(quoteSystemd).join(" ")}
StandardOutput=append:${spec.logFile}
StandardError=append:${spec.logFile}
`,
    timer: `[Unit]
Description=Run ${spec.name} every ${spec.intervalMinutes} minutes

[Timer]
OnBootSec=2min
OnUnitActiveSec=${spec.intervalMinutes}min
Persistent=true

[Install]
WantedBy=timers.target
`,
  };
}

const shq = (a) => `'${a.replace(/'/g, "'\\''")}'`;
// cron can only express intervals that divide an hour, or whole hours that divide a day.
export function cronTimes(minutes) {
  if (minutes < 60 && 60 % minutes === 0) return `*/${minutes} * * * *`;
  const hours = minutes / 60;
  if (Number.isInteger(hours) && hours <= 24 && 24 % hours === 0) return hours === 24 ? "0 0 * * *" : `0 */${hours} * * *`;
  throw new Error(`cron cannot run every ${minutes} minutes; use a divisor of 60 minutes or of 24 hours`);
}
export const renderCron = (spec) =>
  `${cronTimes(spec.intervalMinutes)} cd ${shq(spec.cwd)} && PATH=${shq(spec.pathEnv)} ${spec.program.map(shq).join(" ")} >> ${shq(spec.logFile)} 2>&1`;

export const platformKind = (platform = process.platform) => (platform === "darwin" ? "launchd" : platform === "linux" ? "systemd" : "cron");

export function unitFiles(kind, name, home = os.homedir()) {
  if (kind === "launchd") return [path.join(home, "Library", "LaunchAgents", `${name}.plist`)];
  if (kind === "systemd") return ["service", "timer"].map((ext) => path.join(home, ".config", "systemd", "user", `${name}.${ext}`));
  return [];
}

const run = (cmd, args) => execFileSync(cmd, args, { stdio: "ignore" });

export function install(kind, spec) {
  const files = unitFiles(kind, spec.name);
  if (kind === "launchd") {
    fs.mkdirSync(path.dirname(files[0]), { recursive: true });
    fs.writeFileSync(files[0], renderLaunchd(spec));
    const domain = `gui/${process.getuid()}`;
    try {
      run("launchctl", ["bootout", domain, files[0]]);
    } catch (e) {
      ignore("the job is not loaded yet: nothing to boot out", e);
    }
    run("launchctl", ["bootstrap", domain, files[0]]);
  } else if (kind === "systemd") {
    const { service, timer } = renderSystemd(spec);
    fs.mkdirSync(path.dirname(files[0]), { recursive: true });
    fs.writeFileSync(files[0], service);
    fs.writeFileSync(files[1], timer);
    run("systemctl", ["--user", "daemon-reload"]);
    run("systemctl", ["--user", "enable", "--now", `${spec.name}.timer`]);
  }
  return files;
}

export function uninstall(kind, name) {
  const files = unitFiles(kind, name);
  if (kind === "launchd" && fs.existsSync(files[0])) {
    try {
      run("launchctl", ["bootout", `gui/${process.getuid()}`, files[0]]);
    } catch (e) {
      ignore("the job is already unloaded: the unit file is removed below", e);
    }
  }
  if (kind === "systemd" && fs.existsSync(files[1])) {
    try {
      run("systemctl", ["--user", "disable", "--now", `${name}.timer`]);
    } catch (e) {
      ignore("the timer is already disabled: the unit files are removed below", e);
    }
  }
  for (const f of files) fs.rmSync(f, { force: true });
  if (kind === "systemd") {
    try {
      run("systemctl", ["--user", "daemon-reload"]);
    } catch (e) {
      ignore("systemd is not reachable for a reload: the unit files are already gone", e);
    }
  }
  return files;
}

export const isInstalled = (kind, name) => kind !== "cron" && unitFiles(kind, name).every((f) => fs.existsSync(f));
