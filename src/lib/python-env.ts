import fs from "node:fs";
import path from "node:path";

/**
 * Resolves the Python executable for collector scripts and Playwright PDF rendering.
 * Prefers COLLECTOR_PYTHON, then OS-appropriate collector/.venv binaries, and falls
 * back to "python" on Windows (avoiding the Microsoft Store python3 alias) or "python3".
 */
export function resolvePythonExecutable(): string {
  const configured = process.env.COLLECTOR_PYTHON?.trim();
  if (configured) {
    return configured;
  }

  const candidates =
    process.platform === "win32"
      ? [
          path.resolve("collector", ".venv", "Scripts", "python.exe"),
          path.resolve("collector", ".venv", "bin", "python"),
        ]
      : [
          path.resolve("collector", ".venv", "bin", "python"),
          path.resolve("collector", ".venv", "Scripts", "python.exe"),
        ];

  for (const candidate of candidates) {
    if (fs.existsSync(/*turbopackIgnore: true*/ candidate)) {
      return candidate;
    }
  }

  return process.platform === "win32" ? "python" : "python3";
}
