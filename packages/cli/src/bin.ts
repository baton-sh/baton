#!/usr/bin/env node
import { runCli } from "./program.js";

runCli(process.argv).catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`Error: ${msg}`);
  process.exitCode = 1;
});
