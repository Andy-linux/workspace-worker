import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type SlackSecrets = {
  app_token: string;
  bot_token: string;
};

export function slackSecretsPath(stateDir: string): string {
  return path.join(stateDir, ".slack.dpapi");
}

export async function loadSlackSecrets(stateDir: string): Promise<SlackSecrets | null> {
  const envApp = process.env.GWW_SLACK_APP_TOKEN?.trim();
  const envBot = process.env.GWW_SLACK_BOT_TOKEN?.trim();
  if (envApp && envBot) {
    return { app_token: envApp, bot_token: envBot };
  }

  const dpapiPath = slackSecretsPath(stateDir);
  if (!fs.existsSync(dpapiPath)) return null;

  const { stdout } = await execFileAsync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String((Get-Content -Raw -Path '${dpapiPath.replace(/'/g, "''")}').Trim()); [Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser))`,
    ],
    { windowsHide: true, timeout: 10_000 },
  );

  const raw = stdout.trim();
  if (!raw) return null;
  const parsed = JSON.parse(raw) as Partial<SlackSecrets>;
  return {
    app_token: parsed.app_token?.trim() ?? "",
    bot_token: parsed.bot_token?.trim() ?? "",
  };
}

export async function saveSlackSecrets(stateDir: string, secrets: Partial<SlackSecrets>): Promise<void> {
  fs.mkdirSync(stateDir, { recursive: true });
  const existing = (await loadSlackSecrets(stateDir).catch(() => null)) ?? { app_token: "", bot_token: "" };
  const merged: SlackSecrets = {
    app_token: secrets.app_token !== undefined ? secrets.app_token.trim() : existing.app_token,
    bot_token: secrets.bot_token !== undefined ? secrets.bot_token.trim() : existing.bot_token,
  };
  const dpapiPath = slackSecretsPath(stateDir);
  const payloadJson = JSON.stringify(merged);
  await execFileAsync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `Add-Type -AssemblyName System.Security; $bytes=[Text.Encoding]::UTF8.GetBytes($env:GWW_TMP_SLACK_JSON); $enc=[Security.Cryptography.ProtectedData]::Protect($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [IO.File]::WriteAllText('${dpapiPath.replace(/'/g, "''")}', [Convert]::ToBase64String($enc), [Text.Encoding]::ASCII)`,
    ],
    {
      windowsHide: true,
      timeout: 10_000,
      env: { ...process.env, GWW_TMP_SLACK_JSON: payloadJson },
    },
  );
}
