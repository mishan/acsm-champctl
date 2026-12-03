#!/usr/bin/env node
/**
 * gridmom profile: a league profile checked before anything runs with it,
 * offline, every problem named at once.
 */

import { pathToFileURL } from "node:url"

import { loadProfile, ProfileError } from "../profile/load.js"
import { runCli, UsageError } from "./args.js"

const USAGE = `gridmom profile — check a league profile

Usage:
  gridmom profile check <file|id>   say everything wrong with a profile, or that it's good

Reads nothing but the file: no Server Manager, no Discord.

Exit codes:
  0  the profile is good to use
  1  it has problems, each named
  3  it couldn't be read at all, or a usage mistake
`

export async function main(argv: readonly string[]): Promise<number> {
  const [command, target, ...rest] = argv
  if ([command, target].some((a) => a === "-h" || a === "--help")) {
    process.stdout.write(USAGE)
    return 0
  }
  if (command !== "check")
    throw new UsageError(command ? `Unknown command ${command}` : "profile needs a command: check")
  if (!target || rest.length) throw new UsageError("profile check takes one profile, by path or id")
  try {
    const profile = await loadProfile(target)
    process.stdout.write(`${target}: ${profile.name} is good to use.\n`)
    return 0
  } catch (e) {
    if (!(e instanceof ProfileError)) throw e
    process.stdout.write(`${e.message}\n`)
    return 1
  }
}

/** Entry point for `gridmom profile`. */
export async function run(argv: readonly string[]): Promise<void> {
  await runCli({ name: "gridmom profile", usage: USAGE, main }, argv)
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await run(process.argv.slice(2))
}
