import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

export interface DetectedTools {
  t3: boolean;
  claude: boolean;
  codex: boolean;
  gemini: boolean;
  larkCli: boolean;
  llmApiKeyEnv: string | null;
}

function commandExists(cmd: string): boolean {
  try {
    execFileSync(process.platform === "win32" ? "where" : "which", [cmd], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

export function detectLocalTools(env: NodeJS.ProcessEnv = process.env): DetectedTools {
  const keyOrder = ["BATON_LLM_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY"];
  const foundKey = keyOrder.find((k) => Boolean(env[k]?.trim())) ?? null;
  return {
    t3: commandExists("t3"),
    claude: commandExists("claude"),
    codex: commandExists("codex"),
    gemini: commandExists("gemini"),
    larkCli: commandExists("lark-cli"),
    llmApiKeyEnv: foundKey,
  };
}

export interface InitOptions {
  configDir: string;
  templateDir: string;
  force?: boolean;
  enableLark?: boolean;
}

export interface InitResult {
  configDir: string;
  created: string[];
  skipped: string[];
  detected: DetectedTools;
}

const TEMPLATE_PAIRS: Array<[string, string]> = [
  ["baton.example.yaml", "baton.yaml"],
  ["workspaces.example.yaml", "workspaces.yaml"],
  ["routines.example.yaml", "routines.yaml"],
  ["persona.example.md", "persona.md"],
];

export function runInit(options: InitOptions): InitResult {
  const detected = detectLocalTools();
  const configDir = path.resolve(options.configDir);
  fs.mkdirSync(configDir, { recursive: true });

  const created: string[] = [];
  const skipped: string[] = [];

  let foundTemplates = 0;
  for (const [srcName, dstName] of TEMPLATE_PAIRS) {
    const srcPath = path.join(options.templateDir, srcName);
    const dstPath = path.join(configDir, dstName);
    if (!fs.existsSync(srcPath)) continue;
    foundTemplates++;
    if (fs.existsSync(dstPath) && !options.force) {
      skipped.push(dstPath);
      continue;
    }
    let content = fs.readFileSync(srcPath, "utf8");
    if (dstName === "baton.yaml" && options.enableLark) {
      content = content.replace(/^(\s*lark:\s*\n\s*enabled:\s*)false/m, "$1true");
    }
    fs.writeFileSync(dstPath, content, "utf8");
    created.push(dstPath);
  }
  if (foundTemplates === 0) {
    throw new Error(`No Baton config templates found in ${options.templateDir}.`);
  }

  return { configDir, created, skipped, detected };
}
