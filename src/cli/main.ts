/**
 * gridmom: every program behind one command, `gridmom <command> ...`. Each
 * command's module loads only when it runs, so `gridmom check` doesn't pull in
 * Discord or the web server.
 */

interface Command {
  load: () => Promise<{ run: (argv: readonly string[]) => Promise<void> }>
  about: string
}

const COMMANDS: Record<string, Command> = {
  check: { load: () => import("./gridmom.js"), about: "check a championship for mistakes" },
  list: { load: () => import("./gridmom.js"), about: "list the league's championships" },
  laps: { load: () => import("./gridmom.js"), about: "propose a round's race laps" },
  championship: {
    load: () => import("./championship.js"),
    about: "create a championship",
  },
  finalize: {
    load: () => import("./finalize.js"),
    about: "set a race's format and push it",
  },
  liveries: {
    load: () => import("./liveries.js"),
    about: "upload custom liveries and assign them",
  },
  spectator: {
    load: () => import("./spectator.js"),
    about: "record every race from a car parked on the server",
  },
  archive: { load: () => import("./archive.js"), about: "keep a copy of every championship" },
  serve: { load: () => import("./serve.js"), about: "the GridMom web UI" },
  bot: { load: () => import("./bot.js"), about: "GridMom's voice in Discord" },
  upload: { load: () => import("./upload.js"), about: "take livery uploads from one-time links" },
  mcp: { load: () => import("./mcp.js"), about: "league data for an MCP client" },
  profile: { load: () => import("./profile.js"), about: "check a league profile" },
}

// The checker's subcommands were its own; it still reads them from its argv.
const CHECKER = new Set(["check", "list", "laps"])

const USAGE = `gridmom: run a sim racing league on Assetto Server Manager

Usage:
  gridmom <command> [options]
  gridmom <command> --help

Commands:
${Object.entries(COMMANDS)
  .map(([name, c]) => `  ${name.padEnd(14)}${c.about}`)
  .join("\n")}
`

export async function run(argv: readonly string[]): Promise<void> {
  const [name, ...rest] = argv
  if (name === undefined || name === "-h" || name === "--help" || name === "help") {
    process.stdout.write(USAGE)
    if (name === undefined) process.exitCode = 2
    return
  }
  const command = COMMANDS[name]
  if (!command) {
    process.stderr.write(`gridmom: no command "${name}"\n\n${USAGE}`)
    process.exitCode = 2
    return
  }
  const { run: runCommand } = await command.load()
  await runCommand(CHECKER.has(name) ? argv : rest)
}
