import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const label = "io.github.geminixiang.pi-slack-collector";

const escape = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function plist(node: string, main: string, logFile: string) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escape(node)}</string>
    <string>${escape(main)}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardErrorPath</key>
  <string>${escape(logFile)}</string>
</dict>
</plist>
`;
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  process.stdout.write(
    plist(
      process.execPath,
      fileURLToPath(new URL("./main.ts", import.meta.url)),
      join(homedir(), "Library", "Logs", "pi-slack-collector.log"),
    ),
  );
