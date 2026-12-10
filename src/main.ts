#!/usr/bin/env node
/**
 * The executable. Kept to this: everything testable lives in cli.ts, which
 * takes its output as an argument and returns an exit code instead of ending
 * the process.
 */
import { main } from "./cli.js";

process.exitCode = await main(process.argv.slice(2));
