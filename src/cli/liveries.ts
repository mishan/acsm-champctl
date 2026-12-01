#!/usr/bin/env node
/**
 * champctl-liveries — upload a pack of custom liveries and assign them.
 *
 * Replaces the two manual steps in the race-week routine: getting a zip of
 * skins onto the server, and then clicking through the entry list reassigning
 * each driver to the skin they submitted.
 *
 * **The assignment is made on the championship, never on an event.** ACSM
 * builds each round's `entry_list.ini` from the class entrants and lets the
 * round's own entry list override six properties on top, so the class list is
 * the one write that applies everywhere. `src/liveries/plan.ts` has the detail,
 * including how a plan notices when a round would override the change anyway.
 *
 * **Writing requires an explicit `--push`**, like the other write commands. The
 * default reads the pack, matches it against the entry list, and prints what it
 * would do.
 *
 * This is deliberately a CLI and not a screen. The intended operator is a
 * Discord bot taking uploads from drivers directly, and it wants an engine and
 * an argument list rather than a form.
 */

import { createWriteStream } from "node:fs"
import { mkdir, readFile, stat } from "node:fs/promises"
import { hostname } from "node:os"
import { dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

import { AcsmError, asMessage, HttpAcsmReader } from "../acsm/client.js"
import { AcsmAuthError, AcsmSession, PasswordChangeRequiredError } from "../acsm/session.js"
import { events } from "../acsm/view.js"
import {
  LiveryApplyError,
  MultiClassError,
  PracticeRestartError,
  RosterChangedError,
  applyLiveries,
} from "../liveries/apply.js"
import { ChampionshipDriftError, ChampionshipUnverifiedError } from "../acsm/championship-save.js"
import { carsetFilename, carsetPlan, writeCarset } from "../liveries/carset.js"
import { SqliteClaimStore } from "../liveries/claims.js"
import { carCoverage, parseCarSkins, racedCars, renderCoverage } from "../liveries/coverage.js"
import { dirSource, importSkins, stockFrom, zipSource } from "../liveries/library.js"
import { defaultStorePath } from "../sqlite.js"
import {
  DEFAULT_LIMITS,
  forMessage,
  type Livery,
  LiveryPackError,
  liveryPack,
  type PackLimits,
  readLiveryPack,
  readSingleLivery,
} from "../liveries/pack.js"
import { ANY_CHAMPIONSHIP, type DrainHalt, SqliteSubmissionQueue } from "../liveries/queue.js"
import { LIBRARY, SqliteLiveryStore } from "../liveries/store.js"
import { loadProfile } from "../profile/load.js"
import {
  LiveryPlanError,
  type LiveryPlan,
  planLiveries,
  unreachableRounds,
} from "../liveries/plan.js"
import {
  confirm,
  defaultProfile,
  forgetSharedCache,
  reportUsageError,
  runCli,
  UsageError,
} from "./args.js"

export { UsageError }

export const USAGE = `champctl-liveries — upload custom liveries and assign them

Usage:
  champctl-liveries <championship-id> --zip <pack.zip> [options]
  champctl-liveries <championship-id> --carset <out.zip> [options]
  champctl-liveries <championship-id> --claims [--release <discord-user-id>]
  champctl-liveries <championship-id> --drain [--push]
  champctl-liveries [<championship-id>] --drain --push --watch [--interval <s>]
  champctl-liveries <championship-id> --clear-halt
  champctl-liveries <championship-id> --coverage
  champctl-liveries --import <zip-or-folder> --stock <folder> [--push]

The pack is a zip of zips, one folder per car model:

  rss_formula_hybrid_2021/Misha.zip
  rss_formula_hybrid_2021/postaL.zip
  ford_transit/Stream.zip

Each inner zip is one driver's skin folder — a .dds livery and its preview and
ui_skin.json. The inner zip's name is matched against the entrant's name
exactly, and becomes the skin folder on the server.

Options:
  --zip <path>          the livery pack
  --carset <path>       instead of uploading, write the carset every driver
                        installs — every livery champctl has applied to this
                        championship, as one archive you can drop on Content
                        Manager. Reads the local store; touches no server.
  --drain               apply everything drivers have sent through the bot.
                        One championship save for the lot, not one per driver.
  --watch               keep draining on a timer. This is what makes uploads
                        self-serve, and it is this process — the one with the
                        credentials — that does it, never the bot.
  --interval <s>        seconds between drains under --watch (default: 120)
  --clear-halt          let liveries be applied to this championship again after
                        a save that changed more than the liveries. Restore the
                        championship from the backup the error named first.
  --coverage            list the custom skins the server has for this
                        championship's cars that aren't in its carset. Also
                        records those cars, so its carset includes them.
  --import <path>       add skins collected before champctl to the library,
                        from a zip or folder holding <car>/skins/<folder>/.
                        Every championship racing that car gets them in its
                        carset; one a season uploaded wins over an import.
  --stock <folder>      the cars' original downloads, required with --import.
                        Their skins are left out, and so is any car not in here.
  --claims              list which Discord account is claimed as which driver
  --release <id>        drop that Discord account's claim, freeing the name.
                        Needs --push, like every other write here.
  --store <path>        where applied liveries and claims are kept
                        (default: $CHAMPCTL_STORE, else data/liveries/liveries.db)
  --no-store            apply without recording. The carset will be missing
                        these, and nothing will say so later.
  --restart <round>     restart that round's looping practice server afterwards
  --base-url <url>      override the profile's ACSM base URL
  --profile <id|path>   league profile (default: $CHAMPCTL_PROFILE, else batl)
  --push                actually write. Without it this only previews.
  --yes                 skip the confirmation prompt (for scripts)
  --json                machine-readable plan
  -h, --help            this

Credentials come from CHAMPCTL_USERNAME and CHAMPCTL_PASSWORD. A preview needs
none — it reads the championship export, which is public.

The liveries are assigned on the championship's own entry list, so they apply to
every round. Per-event entry lists are never written. Single-class championships
only — see docs/acsm-champ-form.md 4.4.

Re-running with the same pack uploads every livery again. There is no way to ask
ACSM what is already in a skin folder, so a corrected livery has to be re-sent
rather than guessed at; the championship itself is only written when a skin
assignment actually changes.

Everything pushed is also recorded locally, so --carset can hand drivers the
whole set later. That is the only copy champctl has: a livery uploaded through
ACSM's own web UI is invisible to it and will not be in the carset.

A championship save is checked after it lands: champctl reads the championship
back and compares it with a backup it took first, logged in, beside the store.
If anything besides the liveries changed — or the check itself couldn't run —
every write of liveries to that championship stops, the watcher included, until
someone restores it and runs --clear-halt.

Exit codes:
  0  previewed cleanly, pushed, drained, or wrote a carset
  1  nothing there — an empty queue, no recorded liveries, no claims
  2  the pack or the entry list wouldn't allow it
  3  a usage mistake, or champctl itself failed
  4  stopped: a save changed more than the liveries, or couldn't be checked
`

interface Args {
  championshipId?: string
  zip?: string
  carset?: string
  import?: string
  stock?: string
  coverage: boolean
  drain: boolean
  watch: boolean
  /** Unset unless --interval was given: the guard below has to tell the two apart. */
  intervalSeconds?: number
  claims: boolean
  release?: string
  clearHalt: boolean
  store?: string
  noStore: boolean
  restart?: number
  profile: string
  baseUrl?: string
  push: boolean
  yes: boolean
  json: boolean
  help: boolean
}

export function parseArgs(argv: readonly string[]): Args {
  const args: Args = {
    profile: defaultProfile(),
    drain: false,
    coverage: false,
    watch: false,
    claims: false,
    clearHalt: false,
    noStore: false,
    push: false,
    yes: false,
    json: false,
    help: false,
  }
  const rest: string[] = []

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string
    const next = (): string => {
      const v = argv[++i]
      if (v === undefined) throw new UsageError(`${a} needs a value`)
      if (v.startsWith("-") && !/^-\d/.test(v)) {
        throw new UsageError(
          `${a} needs a value, but the next argument is ${JSON.stringify(v)}, which looks like ` +
            `another option.`,
        )
      }
      return v
    }

    switch (a) {
      case "-h":
      case "--help":
        args.help = true
        break
      case "--zip":
        args.zip = next()
        break
      case "--carset":
        args.carset = next()
        break
      case "--drain":
        args.drain = true
        break
      case "--import":
        args.import = next()
        break
      case "--stock":
        args.stock = next()
        break
      case "--coverage":
        args.coverage = true
        break
      case "--watch":
        args.watch = true
        break
      case "--interval": {
        const seconds = Number(next())
        if (!Number.isFinite(seconds) || seconds < 5) {
          // A tighter loop is a login and an export every few seconds against a
          // server that is also running races. Five is already generous.
          throw new UsageError(
            `--interval must be at least 5 seconds, not ${JSON.stringify(argv[i])}.`,
          )
        }
        args.intervalSeconds = seconds
        break
      }
      case "--claims":
        args.claims = true
        break
      case "--clear-halt":
        args.clearHalt = true
        break
      case "--release":
        args.release = next()
        break
      case "--store":
        args.store = next()
        break
      case "--no-store":
        args.noStore = true
        break
      case "--restart": {
        const raw = next()
        if (!/^\d+$/.test(raw.trim()) || Number(raw) < 1) {
          throw new UsageError(
            `--restart needs a round number from 1, not ${JSON.stringify(raw)}. It is the round ` +
              `whose looping practice server should pick the new liveries up.`,
          )
        }
        args.restart = Number(raw)
        break
      }
      case "--profile":
        args.profile = next()
        break
      case "--base-url":
        args.baseUrl = next()
        break
      case "--push":
        args.push = true
        break
      case "--yes":
        args.yes = true
        break
      case "--json":
        args.json = true
        break
      default:
        if (a.startsWith("-")) throw new UsageError(`Unknown option ${a}`)
        rest.push(a)
    }
  }

  if (rest.length > 1) {
    throw new UsageError(
      `Expected one championship id, but got ${rest.length} arguments: ` +
        `${rest.map((r) => JSON.stringify(r)).join(", ")}. The pack goes after --zip.`,
    )
  }
  if (rest[0] !== undefined) args.championshipId = rest[0]
  return args
}

export function renderPlan(plan: LiveryPlan, restartRound?: number): string {
  const lines: string[] = []
  lines.push(`${plan.championshipName} — liveries`)
  lines.push("")

  for (const a of plan.assignments) {
    // Two different things happen per driver and the difference is worth
    // seeing: a new assignment edits the entry list, a re-upload only replaces
    // the files the entry list already points at.
    const change =
      a.fromSkin === a.skinFolder
        ? `${a.skinFolder} (already assigned, files replaced)`
        : `${a.fromSkin || "(no skin)"} → ${a.skinFolder}`
    lines.push(
      `  ${a.driverName.padEnd(18)} ${change}   ${a.livery.files.length} files, ${a.carModel}`,
    )
    for (const w of a.livery.warnings ?? []) lines.push(`    ${w.name}: ${w.message}`)
  }

  lines.push("")
  lines.push(
    plan.skinChanges.length === 0
      ? `  Every skin is already assigned, so the files are uploaded and the championship is ` +
          `not written.`
      : `  ${plan.skinChanges.length} of ${plan.assignments.length} ` +
          `${plan.skinChanges.length === 1 ? "changes" : "change"} the entry list, so the ` +
          `championship is saved once.`,
  )

  if (plan.skinChanges.length > 0) for (const r of plan.spectatorResets) lines.push(`  ${r}`)

  const unreachable = unreachableRounds(plan)
  if (unreachable.length > 0) {
    lines.push("")
    // Not a warning about tidiness. The write would land in the database and
    // the race would still run the old livery.
    lines.push(
      `  !! Rounds ${unreachable.join(", ")} keep their own entry-list skins, so this change`,
    )
    lines.push(`     would not reach them. See docs/acsm-champ-form.md §4.1.`)
  }

  if (plan.racedRounds.length > 0) {
    lines.push("")
    lines.push(
      `  Rounds ${plan.racedRounds.join(", ")} have already been raced. A skin is cosmetic and ` +
        `results are not touched, so this changes only what those cars look like in replays.`,
    )
  }

  if (restartRound !== undefined) {
    lines.push("")
    lines.push(`  Then: restart round ${restartRound}'s looping practice server.`)
  }

  return lines.join("\n")
}

/**
 * What an error means for the exit code, and what to print with it.
 *
 * Its own function so the mapping can be tested without a server in front of
 * it, because the part worth testing is invisible: `MultiClassError`,
 * `RosterChangedError` and `PracticeRestartError` all extend
 * `LiveryApplyError`, so each has to be matched *before* the general case. Move
 * one below it and every refusal starts reporting itself as champctl failing,
 * which is a 3 telling somebody to file a bug about a championship that is
 * simply not one champctl will write.
 *
 * `undefined` means "not ours" — the caller decides, which for a usage mistake
 * means printing the option list.
 */
export function exitFor(e: unknown): { code: number; message: string } | undefined {
  // A bad pack is something the person can fix by re-zipping, so the message
  // goes out without the usage block — it already says what is wrong with which
  // file, which is more use than the option list.
  if (e instanceof LiveryPackError || e instanceof LiveryPlanError) {
    return { code: 2, message: e.message }
  }
  // Before AcsmError, which both extend: a damaged or unchecked championship is
  // not "champctl failed", it is "stop and look", and 4 is what says so.
  if (e instanceof ChampionshipDriftError || e instanceof ChampionshipUnverifiedError) {
    return { code: EXIT_HALTED, message: e.message }
  }
  if (e instanceof DrainHaltedError) return { code: EXIT_HALTED, message: e.message }
  if (e instanceof RosterChangedError) return { code: 2, message: e.message }
  // A 2 rather than a 3: champctl works exactly as intended here, and the
  // championship is the thing that won't allow it — the same class of answer as
  // a pack that isn't a pack.
  if (e instanceof MultiClassError) return { code: 2, message: e.message }
  // A half-finished job rather than a refusal, and the message says which half
  // landed. Still a 3, because something did go wrong.
  if (e instanceof PracticeRestartError) return { code: 3, message: e.message }
  if (e instanceof LiveryApplyError) return { code: 3, message: e.message }
  if (e instanceof AcsmError) return { code: 3, message: `ACSM: ${e.message}` }
  return undefined
}

export async function main(argv: readonly string[]): Promise<number> {
  try {
    return await runCommand(argv)
  } catch (e) {
    const exit = exitFor(e)
    if (exit) {
      process.stderr.write(`${exit.message}\n`)
      return exit.code
    }
    if (e instanceof UsageError) return reportUsageError(e, USAGE)
    throw e
  }
}

async function runCommand(argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv)
  if (args.help) {
    process.stdout.write(USAGE)
    return 0
  }
  const modes = [
    args.import !== undefined,
    args.coverage,
    args.zip !== undefined,
    args.carset !== undefined,
    args.drain,
    args.claims,
    args.clearHalt,
  ]
  if ((args.import !== undefined || args.coverage) && modes.filter(Boolean).length > 1) {
    throw new UsageError("--import and --coverage each run on their own.")
  }
  if (args.import !== undefined) {
    if (args.championshipId) {
      throw new UsageError(
        "--import adds to the library every championship shares, so it takes no id.",
      )
    }
    if (args.stock === undefined) {
      // Without it every skin that came with a car goes in, which is most of
      // any install and multiplies every carset for nothing.
      throw new UsageError(
        "--import needs --stock <folder>: the cars' original downloads, so the skins that came " +
          "with them are left out.",
      )
    }
    return await importLibrary(args, args.import, args.stock)
  }
  if (args.stock !== undefined) throw new UsageError("--stock only means anything with --import.")
  if (!args.championshipId) {
    const others = [
      args.zip,
      args.carset !== undefined,
      args.claims,
      args.release !== undefined,
      args.clearHalt,
      args.coverage,
      args.restart !== undefined,
    ]
    if (args.drain && args.watch && !others.some(Boolean)) return await watchDrain(args)
    throw new UsageError(
      "Needs a championship id. Only --drain --watch goes without one, taking whatever is queued.",
    )
  }
  if (args.coverage) return await reportCoverage(args, args.championshipId)

  if (args.clearHalt) {
    if (args.zip || args.carset !== undefined || args.drain || args.claims) {
      throw new UsageError("--clear-halt is a job on its own.")
    }
    return await clearHalt(args, args.championshipId)
  }

  if (args.claims || args.release !== undefined) {
    if (args.zip || args.carset !== undefined || args.drain) {
      throw new UsageError(
        "--claims is a separate job from uploading, draining or building a carset.",
      )
    }
    return await manageClaims(args, args.championshipId)
  }

  if (args.carset !== undefined) {
    if (args.drain) {
      throw new UsageError(
        "--carset writes the pack drivers install and --drain applies what they sent. Drain " +
          "first, then build the carset from what it recorded.",
      )
    }
    if (args.zip) {
      throw new UsageError(
        "--carset writes the pack drivers install and --zip uploads one, so they can't both " +
          "run. Do the upload first, then build the carset from what it recorded.",
      )
    }
    return await buildCarsetFile(args, args.championshipId)
  }

  if (args.drain) {
    if (args.zip) {
      throw new UsageError("--drain applies what drivers sent; --zip applies a pack you assembled.")
    }
    // Refused rather than ignored. --claims and --carset are checked above, so
    // a run that asked for both used to do the other one silently and report
    // success for a drain that never happened.
    if (args.restart !== undefined) {
      throw new UsageError(
        "--restart doesn't apply to --drain. A driver uploading at 8pm must not be able to " +
          "disconnect everyone in practice, so the drain never restarts one; the liveries appear " +
          "at the next practice start. Use --restart with --zip.",
      )
    }
    return args.watch
      ? await watchDrain(args, args.championshipId)
      : await drain(args, args.championshipId)
  }

  if (args.intervalSeconds !== undefined && !args.watch) {
    throw new UsageError("--interval only means anything with --watch.")
  }

  if (args.watch) {
    throw new UsageError("--watch only means anything with --drain.")
  }

  if (!args.zip) throw new UsageError("Needs a livery pack: --zip <pack.zip>.")

  const profile = await loadProfile(args.profile)
  const baseUrl = args.baseUrl ?? profile.acsmBaseUrl
  if (!baseUrl) {
    throw new UsageError(
      `No ACSM base URL. Set acsmBaseUrl in the ${args.profile} profile, or pass --base-url.`,
    )
  }

  const packBytes = await readPack(args.zip)
  const pack = readLiveryPack(packBytes, DEFAULT_LIMITS)

  // The export is public, so a preview needs no credentials — unlike
  // champctl-finalize, whose preview has to read a form. The championship form
  // is only read when there is something to write.
  const reader = new HttpAcsmReader({ baseUrl })
  const championship = await reader.exportChampionship(args.championshipId)
  const plan = planLiveries(championship, args.championshipId, pack)

  const eventIds = events(championship).map((ev) => ev.ID ?? "")
  if (args.restart !== undefined && !eventIds[args.restart - 1]) {
    throw new UsageError(
      `--restart ${args.restart}: this championship has ${eventIds.length} rounds.`,
    )
  }

  if (args.json) {
    process.stdout.write(`${JSON.stringify({ ...plan, pack: undefined }, replacer, 2)}\n`)
  } else {
    process.stdout.write(`${renderPlan(plan, args.restart)}\n`)
  }

  if (!args.push) {
    if (!args.json) process.stdout.write("\nPreview only. Re-run with --push to apply.\n")
    return 0
  }

  const say = (line: string): void => {
    if (args.json) process.stderr.write(line)
    else process.stdout.write(line)
  }

  const session = new AcsmSession({ baseUrl, afterWrite: forgetSharedCache })
  await login(session)

  const halt = await haltFor(args, args.championshipId!)
  if (halt) throw new DrainHaltedError(args.championshipId!, halt)

  if (!args.yes && !(await confirm("\nUpload and assign these?"))) {
    say("Nothing sent.\n")
    return 0
  }

  // The drain's lease, so a pack pushed by hand and a drain pass can't both
  // replace the whole championship at once.
  const queue = await SqliteSubmissionQueue.open(storePath(args))
  const holder = `${hostname()}:${process.pid}`
  const lease = await queue.acquireDrainLease(
    args.championshipId!,
    holder,
    new Date(),
    DRAIN_LEASE_MS,
  )
  if (!lease.ok) {
    queue.close()
    say(
      `Another drain is running (${lease.heldBy}, until ${lease.until}). ` +
        `Applying two at once loses one of them, so this one is not starting.\n`,
    )
    return 3
  }
  let store: SqliteLiveryStore | undefined
  // Renewed as the drain renews its own: a large pack can outlast the lease.
  let lostLease = false
  const renewal = setInterval(() => {
    void queue
      .renewDrainLease(args.championshipId!, holder, new Date(), DRAIN_LEASE_MS)
      .then((held) => {
        if (!held) lostLease = true
      })
      .catch(() => {
        lostLease = true
      })
  }, DRAIN_LEASE_MS / 3)
  renewal.unref()
  try {
    // Again under the lease: a drain whose save drifted may have halted the
    // championship and let go while the prompt above was open.
    const haltedSince = await queue.drainHalt(args.championshipId!)
    if (haltedSince) throw new DrainHaltedError(args.championshipId!, haltedSince)

    store = args.noStore ? undefined : await SqliteLiveryStore.open(storePath(args))
    const result = await applyLiveries(session, plan, {
      ...(args.restart !== undefined ? { restartPracticeRound: args.restart } : {}),
      eventIds,
      backupDir: backupDirFor(args),
      ...(store ? { record: store, source: "zip" as const } : {}),
      beforePost: leaseGuard(queue, args.championshipId!, holder, () => lostLease),
    }).catch((e: unknown) => haltOnDamage(args, args.championshipId!, e))
    say(
      `Uploaded ${result.uploaded.length} ${result.uploaded.length === 1 ? "livery" : "liveries"}` +
        `${result.championshipSaved ? ", championship saved" : ", championship unchanged"}` +
        `${result.practiceRestarted ? ", practice restarted" : ""}.\n`,
    )
    if (store) {
      // Named rather than silent: the carset is only as complete as this, and
      // "recorded" is the word that makes --carset make sense later.
      say(`Recorded ${plan.assignments.length} for the carset in ${storePath(args)}.\n`)
    }
  } finally {
    clearInterval(renewal)
    store?.close()
    await queue.releaseDrainLease(args.championshipId!, holder)
    queue.close()
  }
  return 0
}

/**
 * Applies everything drivers have sent through the bot
 * (docs/discord-livery-upload.md §5).
 *
 * **One pack, one championship save, for the lot.** `saveChampionshipSkins`
 * does GET the form → mutate → POST the whole form, so draining three
 * submissions as three applies is three overlapping read-modify-write cycles
 * against a full-form replace — a lost update waiting for the week three people
 * upload at once. `RosterChangedError` does not catch it: that guard compares
 * the *names* on the form, and a concurrent skin write does not change them.
 *
 * **Per-submission planning, not all-or-nothing.** The `--zip` path refuses a
 * whole pack when one driver is missing from the entry list, which is right for
 * a pack somebody assembled by hand. Here it would mean one driver leaving the
 * league blocks everyone else's liveries, so a submission that no longer
 * matches is refused with a reason and the rest go through.
 */
interface DrainOptions {
  /** Under --watch: say nothing when there was nothing to do. */
  quiet?: boolean
}

async function drain(
  args: Args,
  championshipId: string,
  options: DrainOptions = {},
): Promise<number> {
  const baseUrl = args.baseUrl ?? (await loadProfile(args.profile)).acsmBaseUrl
  if (!baseUrl) {
    throw new UsageError(
      `No ACSM base URL. Set acsmBaseUrl in the ${args.profile} profile, or pass --base-url.`,
    )
  }

  // Progress goes to stderr under --json, the same way the --zip path does it,
  // so `--drain --push --json | jq` gets one object and nothing else. The drain
  // is the path most likely to be run from a wrapper, and it was the one path
  // that ignored the flag.
  const say = (line: string): void => {
    if (args.json) process.stderr.write(line)
    else process.stdout.write(line)
  }
  const emit = (result: Record<string, unknown>): void => {
    if (args.json) process.stdout.write(`${JSON.stringify(result, replacer, 2)}\n`)
  }

  const queue = await SqliteSubmissionQueue.open(storePath(args))
  const holder = `${hostname()}:${process.pid}`
  let renewal: NodeJS.Timeout | undefined

  // Before the lease, the queue and the network: a halted championship gets no
  // login, no export read, and no heartbeat — so the bot stops telling drivers
  // their uploads apply by themselves.
  const halt = await queue.drainHalt(championshipId)
  if (halt) {
    queue.close()
    if (!options.quiet) say(`${new DrainHaltedError(championshipId, halt).message}\n`)
    emit({ championshipId, halted: true, reason: halt.reason, backup: halt.backup ?? null })
    return EXIT_HALTED
  }

  try {
    const lease = await queue.acquireDrainLease(championshipId, holder, new Date(), DRAIN_LEASE_MS)
    if (!lease.ok) {
      // The watcher just tries again next interval — an operator draining by
      // hand is the normal reason to find it busy, and a log line per pass
      // about it would be noise. A one-shot run says so and stops.
      if (options.quiet) return 0
      say(
        `Another drain is running (${lease.heldBy}, until ${lease.until}). ` +
          `Applying two at once loses one of them, so this one is not starting.\n`,
      )
      emit({ championshipId, busy: true, heldBy: lease.heldBy, until: lease.until })
      return 3
    }

    // Renewed while the run is in flight. Uploading twenty-five liveries can
    // outlast the lease, and a lease that lapsed mid-upload would let the next
    // drain in to do exactly what the lease exists to prevent. Unref'd so it
    // never holds the process open.
    let lostLease = false
    renewal = setInterval(() => {
      void queue
        .renewDrainLease(championshipId, holder, new Date(), DRAIN_LEASE_MS)
        .then((held) => {
          if (!held) lostLease = true
        })
        .catch(() => {
          lostLease = true
        })
    }, DRAIN_LEASE_MS / 3)
    renewal.unref()

    const waiting = await queue.queued(championshipId)
    if (waiting.length === 0) {
      // The heartbeat goes down even on an empty pass: an idle watcher is
      // exactly what proves to the bot that uploads really do apply themselves.
      if (args.push) await queue.recordDrainRun(championshipId, new Date())
      if (!options.quiet) say(`Nothing waiting for ${championshipId}.\n`)
      emit({ championshipId, waiting: 0, applied: [], refused: [], deferred: [] })
      // Checked before the network on purpose. A watcher over an empty queue
      // never logs in, never fetches an export, and never shows up in ACSM's
      // logs at all.
      return 1
    }

    const reader = new HttpAcsmReader({ baseUrl })
    const championship = await reader.exportChampionship(championshipId)

    // Re-read here rather than trusting the bot's unpacking. Same bytes, same
    // checks, second time — and the entry list has had time to change since the
    // driver pressed send.
    const usable: { id: number; livery: ReturnType<typeof readSingleLivery> }[] = []
    const refused: { id: number; driverName: string; reason: string }[] = []
    for (const submission of waiting) {
      try {
        usable.push({
          id: submission.id,
          livery: readSingleLivery(
            submission.body,
            { carModel: submission.carModel, driverName: submission.driverName },
            DEFAULT_LIMITS,
          ),
        })
      } catch (e) {
        // Only a pack refusal is the driver's to answer for. champctl failing to
        // read bytes it already accepted once — an allocation failure, a bug —
        // is champctl's problem, and filing it as a refusal would drop their zip
        // and blame them for it on the way out.
        if (!(e instanceof LiveryPackError)) throw e
        refused.push({
          id: submission.id,
          driverName: submission.driverName,
          reason: e.message,
        })
      }
    }

    // Planned one at a time so a driver who has left the entry list takes only
    // their own submission down. `planLiveries` refuses a whole pack, which is
    // the wrong answer here and the right one for --zip.
    const planned: typeof usable = []
    for (const candidate of usable) {
      try {
        planLiveries(championship, championshipId, liveryPack([candidate.livery]))
        planned.push(candidate)
      } catch (e) {
        if (!(e instanceof LiveryPlanError)) throw e
        // A championship-wide refusal is not this driver's to pay for. Planning
        // one at a time turns it into a refusal of every submission in turn, and
        // settling those would drop the artwork of everyone who uploaded that
        // week over a second class an operator can remove in a minute. Stop, and
        // leave the queue exactly as it was.
        if (e.scope === "championship") throw e
        refused.push({
          id: candidate.id,
          driverName: candidate.livery.driverName,
          reason: e.message,
        })
      }
    }

    // Filled up to the pack limits rather than handed the lot. `liveryPack`
    // refuses more than `maxSkins` or `maxTotalBytes` across the batch, and that
    // refusal is not any one driver's fault — thrown from here it aborted the
    // whole drain, every pass, for ever, with no way to clear the queue but
    // sqlite3. What is left over is still queued and goes next pass.
    const { batch: applying, deferred } = fillBatch(planned, DEFAULT_LIMITS)

    for (const r of refused) {
      say(`  refused  ${forMessage(r.driverName).padEnd(18)} ${r.reason}\n`)
    }
    for (const d of deferred) {
      say(
        `  deferred ${forMessage(d.livery.driverName).padEnd(18)} ` +
          `over the batch limit, staying queued for the next pass\n`,
      )
    }

    if (applying.length === 0) {
      say(`\nNothing left to apply.\n`)
      if (args.push) {
        const now = new Date()
        for (const r of refused) await queue.markRefused(r.id, r.reason, now)
        // The heartbeat belongs here too. One permanently-refusable submission
        // took every pass down this branch, the heartbeat went stale, and the
        // bot started telling drivers auto-apply was not running while the
        // watcher was alive and would have applied their upload fine.
        await queue.recordDrainRun(championshipId, now)
      }
      emit({
        championshipId,
        waiting: waiting.length,
        applied: [],
        refused,
        deferred: deferred.map((d) => d.livery.driverName),
      })
      // 2, not 1. The queue was not empty — it was refused, which is what 2
      // means, and a wrapper branching on 1 would report "nothing to do" to a
      // league whose drivers were all turned away.
      return refused.length > 0 ? 2 : 1
    }

    const plan = planLiveries(
      championship,
      championshipId,
      liveryPack(applying.map((a) => a.livery)),
    )
    if (!options.quiet && !args.json) process.stdout.write(`${renderPlan(plan)}\n`)

    if (!args.push) {
      say("\nPreview only. Re-run with --push to apply.\n")
      emit({
        championshipId,
        waiting: waiting.length,
        plan: { ...plan, pack: undefined },
        applied: [],
        refused,
        deferred: deferred.map((d) => d.livery.driverName),
      })
      // Always 0 here, unlike --zip. Everything in the queue is artwork a
      // driver sent since the last drain, so there is work to do even when no
      // `EntryList.Skin` changes — the skin folder is the driver's own name and
      // does not move when they resubmit.
      return 0
    }

    // Re-asserted here rather than trusted from the timer, and checked at all
    // because the timer's answer used to be thrown away. Everything above this
    // point is reads; from here the drain logs in and saves the championship,
    // and a drain that lost the lease doing that is the two-writers case the
    // lease exists to prevent — the later POST replays an entry list read
    // before the other drain's skins landed, and they are gone.
    if (
      lostLease ||
      !(await queue.renewDrainLease(championshipId, holder, new Date(), DRAIN_LEASE_MS))
    ) {
      say(
        `Another drain took ${championshipId} over while this one was reading. ` +
          `Nothing applied — the queue is untouched and the holder is applying it.\n`,
      )
      emit({ championshipId, lostLease: true, applied: [], refused: [], deferred: [] })
      return 3
    }

    const session = new AcsmSession({ baseUrl, afterWrite: forgetSharedCache })
    await login(session)

    if (!args.yes && !(await confirm("\nApply these?"))) {
      say("Nothing sent.\n")
      return 0
    }

    const store = args.noStore ? undefined : await SqliteLiveryStore.open(storePath(args))
    try {
      // No `restartPracticeRound`, ever, on this path. A driver uploading at
      // 8pm must not be able to disconnect everyone in practice over a cosmetic
      // change; the livery appears at the next practice start, which is what
      // the bot's reply told them.
      const result = await applyLiveries(session, plan, {
        ...(store ? { record: store, source: "discord" as const } : {}),
        backupDir: backupDirFor(args),
        beforePost: leaseGuard(queue, championshipId, holder, () => lostLease),
      }).catch(async (e: unknown) => {
        if (e instanceof ChampionshipDriftError || e instanceof ChampionshipUnverifiedError) {
          await queue.haltDrain(championshipId, e.message, e.backup, new Date())
        }
        throw e
      })
      const now = new Date()
      await queue.markApplied(
        applying.map((a) => a.id),
        now,
      )
      for (const r of refused) await queue.markRefused(r.id, r.reason, now)
      await queue.recordDrainRun(championshipId, now)

      // Timestamped under --watch, because this is the only line a daemon's log
      // will have and "when" is the first thing anyone reading it wants.
      const when = options.quiet ? `${now.toISOString()} ` : ""
      say(
        `${when}Applied ${result.uploaded.length} of ${waiting.length} for ${championshipId}, ` +
          // Read off the result rather than asserted. Re-uploading a livery
          // whose skin folder is already assigned changes no `EntryList.Skin`,
          // so `applyLiveries` posts nothing — and the log used to say it had.
          `${result.championshipSaved ? "championship saved" : "championship unchanged"}. ` +
          `Practice was not restarted — these appear at the next practice start.\n`,
      )
      emit({
        championshipId,
        waiting: waiting.length,
        applied: result.uploaded,
        championshipSaved: result.championshipSaved,
        refused,
        deferred: deferred.map((d) => d.livery.driverName),
      })
    } finally {
      store?.close()
    }
    return 0
  } finally {
    if (renewal) clearInterval(renewal)
    await queue.releaseDrainLease(championshipId, holder)
    queue.close()
  }
}

/**
 * How long a drain holds the championship before another one may take over.
 *
 * Long enough that a slow batch of uploads does not lose the lease, short
 * enough that a drain killed mid-run does not lock the championship out for the
 * evening. Renewed at a third of it while a run is in flight, so the number
 * only matters when the holder has actually stopped.
 */
const DRAIN_LEASE_MS = 10 * 60 * 1000

/** Matches the `--interval` line in the usage text. */
const DEFAULT_INTERVAL_SECONDS = 120

/**
 * As many submissions as one pack will carry, and the rest for next time.
 *
 * `liveryPack` refuses a batch over `maxSkins` or `maxTotalBytes`, and that
 * refusal belongs to no driver in particular: thrown from the drain it aborted
 * the run, marked nothing, and did the same on every pass afterwards. Twenty-five
 * drivers with 40 MB liveries is a plausible season opener and is enough to
 * reach it.
 *
 * Order is the queue's, which is submission order, so a driver who has waited
 * longest is not the one deferred.
 */
function fillBatch<T extends { livery: Livery }>(
  candidates: readonly T[],
  limits: PackLimits,
): { batch: T[]; deferred: T[] } {
  const batch: T[] = []
  const deferred: T[] = []
  let total = 0
  for (const candidate of candidates) {
    const next = total + candidate.livery.totalBytes
    if (batch.length >= limits.maxSkins || next > limits.maxTotalBytes) {
      deferred.push(candidate)
      continue
    }
    batch.push(candidate)
    total = next
  }
  return { batch, deferred }
}

/**
 * Drains on a timer, until something stops it
 * (docs/discord-livery-upload.md §5).
 *
 * **This process, not the bot.** The dial in the profile is called `autoApply`
 * and it is a claim about what is running here — the timer needs ACSM
 * credentials, and the whole design turns on the Discord-facing process not
 * having any. So `autoApply: true` in a profile with nothing running this is a
 * promise to drivers that nobody keeps, which is why each pass writes a
 * heartbeat and the bot degrades its wording when the heartbeat goes stale.
 *
 * **The queue is checked before the network.** An idle league is the common
 * case, and reading a local SQLite table costs nothing — so a watcher sitting
 * over an empty queue never logs in, never fetches an export, and never appears
 * in ACSM's logs at all.
 *
 * **Failures back off rather than exiting.** A watcher that dies on the first
 * timeout is a watcher an operator finds out about on race night. Bad
 * credentials are the exception: they will not fix themselves, and retrying a
 * login every two minutes for ever is a worse thing to do to a server than
 * stopping. `wontComeRight` draws that line.
 */
async function watchDrain(args: Args, championshipId?: string): Promise<number> {
  if (!args.push) {
    // A watcher that only previews looks exactly like a watcher that works,
    // in the logs and in the process list, while applying nothing at all.
    throw new UsageError(
      "--watch needs --push. Without it this would preview the same submissions every couple " +
        "of minutes for ever and apply none of them.",
    )
  }

  const intervalSeconds = args.intervalSeconds ?? DEFAULT_INTERVAL_SECONDS
  const intervalMs = intervalSeconds * 1000
  const maxBackoffMs = 15 * 60_000
  let consecutiveFailures = 0
  let stopping = false

  const stop = () => {
    // Sets a flag rather than exiting. A drain interrupted between the skin
    // upload and the championship save leaves a skin on the server that nothing
    // points at, so the loop finishes what it is doing first.
    if (stopping) return
    stopping = true
    process.stderr.write("\nStopping after this pass.\n")
  }
  process.once("SIGINT", stop)
  process.once("SIGTERM", stop)

  process.stderr.write(
    `Draining ${championshipId ?? "whatever is queued"} every ${intervalSeconds}s. ` +
      `Uploads apply by themselves while this is running.\n`,
  )

  const haltLogged = new Set<string>()
  while (!stopping) {
    let failed = false
    let ids: string[] = []
    try {
      ids = championshipId ? [championshipId] : await queuedChampionships(args)
    } catch (e) {
      failed = true
      process.stderr.write(`Couldn't read the queue: ${asMessage(e)}\n`)
    }
    for (const id of ids) {
      if (stopping) break
      try {
        // `--yes` for the duration: a timer cannot answer a prompt, and a watcher
        // blocked on one would sit there looking healthy.
        const code = await drain({ ...args, yes: true }, id, { quiet: true })
        // Halted: stay up, write nothing, say so once. Exiting would only have
        // the container restarted into the same refusal, over and over.
        if (code === EXIT_HALTED) {
          if (!haltLogged.has(id)) {
            process.stderr.write(
              `Stopped applying liveries to ${id}: a save changed more than the ` +
                `liveries, or couldn't be checked. Nothing will be written until someone ` +
                `restores it and runs champctl-liveries ${id} --clear-halt.\n`,
            )
            haltLogged.add(id)
          }
        } else {
          haltLogged.delete(id)
        }
      } catch (e) {
        if (e instanceof ChampionshipDriftError || e instanceof ChampionshipUnverifiedError) {
          // Already recorded as a halt by drain(); the next pass finds it.
          process.stderr.write(`${e.message}\n`)
          haltLogged.add(id)
          continue
        }
        if (wontComeRight(e)) {
          process.stderr.write(
            `Stopping: ${e.message}\nBad credentials don't come right on their own, and ` +
              `retrying a login every ${intervalSeconds}s is worse for the server than stopping.\n`,
          )
          return 3
        }
        // Caught per championship: last season's queue failing every pass must
        // not hold this season's up behind it.
        failed = true
        process.stderr.write(
          `Draining ${id} failed (${consecutiveFailures + 1} in a row): ${asMessage(e)}\n`,
        )
      }
    }
    consecutiveFailures = failed ? consecutiveFailures + 1 : 0

    if (stopping) break
    const backoff = Math.min(intervalMs * 2 ** consecutiveFailures, maxBackoffMs)
    await sleep(consecutiveFailures === 0 ? intervalMs : backoff, () => stopping)
  }

  return 0
}

/**
 * The championships with submissions waiting, for a watcher given none. The
 * bot chose each one when it queued the upload, so this never has to: a
 * championship id in the compose file was one more thing to change every month,
 * and a stale one drained last season's queue while this season's waited.
 */
async function queuedChampionships(args: Args): Promise<string[]> {
  const queue = await SqliteSubmissionQueue.open(storePath(args))
  try {
    const waiting = await queue.waitingChampionships()
    // Only on an empty queue: each championship's own drain records its run,
    // and skips that when halted or failing, which is what stops the bot
    // promising drivers their uploads apply by themselves.
    if (waiting.length === 0) await queue.recordDrainRun(ANY_CHAMPIONSHIP, new Date())
    return waiting
  } finally {
    queue.close()
  }
}

/**
 * A failure the watcher should stop on rather than retry.
 *
 * Only ACSM turning down the account: the login page re-rendered (200), a 401
 * or 403, or a demand for a new password. Every AcsmAuthError used to count,
 * and login() raises one for any answer that isn't a redirect — a 429 from
 * ACSM's login limiter, a 500 while it restarts, a 502 from a proxy in front of
 * it, and a session that expired mid-pass. Each of those stopped the watcher
 * for good over something that would have cleared on the next pass; under
 * Docker's restart policy each also became a burst of immediate re-logins,
 * which is the one thing the limiter answers with more 429s.
 */
export function wontComeRight(e: unknown): e is AcsmAuthError {
  if (e instanceof PasswordChangeRequiredError) return true
  if (!(e instanceof AcsmAuthError)) return false
  return e.status === 200 || e.status === 401 || e.status === 403
}

/** "Stop and look": a championship save changed more than the liveries. */
const EXIT_HALTED = 4

/** A write refused because an earlier save to this championship went wrong. */
/**
 * The last check before a championship save is sent, for a run holding the
 * drain's lease: the lease has to be still this run's, renewed then and there.
 * A large upload or the rate limiter can outlast it, and whoever took it may
 * be saving the whole championship already.
 */
function leaseGuard(
  queue: SqliteSubmissionQueue,
  championshipId: string,
  holder: string,
  lost: () => boolean,
): () => Promise<void> {
  return async () => {
    if (
      lost() ||
      !(await queue.renewDrainLease(championshipId, holder, new Date(), DRAIN_LEASE_MS))
    ) {
      throw new LiveryApplyError(
        `Another drain took ${championshipId} over while this one was running, so the ` +
          `championship wasn't saved. Any skins uploaded are on the server; run this again.`,
      )
    }
  }
}

export class DrainHaltedError extends Error {
  constructor(championshipId: string, halt: DrainHalt) {
    super(
      `Not applying liveries to ${championshipId}: a save on ${halt.haltedAt.toISOString()} ` +
        `changed more than the liveries, or couldn't be checked. ${halt.reason}` +
        `${halt.backup ? ` The championship as it was is in ${halt.backup}.` : ""} Once it is ` +
        `restored, press Resume on the championship in champctl web, or run ` +
        `champctl-liveries ${championshipId} --clear-halt.`,
    )
    this.name = "DrainHaltedError"
  }
}

async function haltFor(args: Args, championshipId: string): Promise<DrainHalt | undefined> {
  const queue = await SqliteSubmissionQueue.open(storePath(args))
  try {
    return await queue.drainHalt(championshipId)
  } finally {
    queue.close()
  }
}

/** Records the halt for a save that damaged or couldn't check the championship, and rethrows. */
async function haltOnDamage(args: Args, championshipId: string, e: unknown): Promise<never> {
  if (e instanceof ChampionshipDriftError || e instanceof ChampionshipUnverifiedError) {
    const queue = await SqliteSubmissionQueue.open(storePath(args))
    try {
      await queue.haltDrain(championshipId, e.message, e.backup, new Date())
    } finally {
      queue.close()
    }
  }
  throw e
}

async function clearHalt(args: Args, championshipId: string): Promise<number> {
  const queue = await SqliteSubmissionQueue.open(storePath(args))
  try {
    const halt = await queue.drainHalt(championshipId)
    if (!halt) {
      process.stdout.write(`Nothing to clear: liveries aren't stopped for ${championshipId}.\n`)
      return 1
    }
    await queue.clearDrainHalt(championshipId)
    process.stdout.write(
      `Cleared. Liveries will apply to ${championshipId} again. It was stopped on ` +
        `${halt.haltedAt.toISOString()}: ${halt.reason}\n`,
    )
    return 0
  } finally {
    queue.close()
  }
}

/**
 * Where a championship save keeps the championship as it was, beside the queue
 * database: a deployment already keeps that directory and backs it up.
 */
function backupDirFor(args: Args): string {
  return join(dirname(storePath(args)), "backups")
}

/** Waits, but wakes early when asked to stop, so Ctrl-C isn't a two-minute wait. */
async function sleep(ms: number, cancelled: () => boolean): Promise<void> {
  const step = 250
  for (let waited = 0; waited < ms; waited += step) {
    if (cancelled()) return
    await new Promise((r) => setTimeout(r, Math.min(step, ms - waited)))
  }
}

/**
 * The operator half of the identity mapping (docs/discord-livery-upload.md §2).
 *
 * Releasing is deliberately not something a driver can do for themselves: a
 * driver who could release their own claim could release it the moment somebody
 * asked them to, which is most of the way to letting anyone take a name off
 * anyone.
 */
async function manageClaims(args: Args, championshipId: string): Promise<number> {
  const store = await SqliteClaimStore.open(storePath(args))
  try {
    if (args.release !== undefined) {
      // Behind --push and a confirmation like every other destructive path
      // here. A release is irreversible, leaves no audit row, and frees a name
      // for anyone to take — so a mistyped-but-valid Discord id is the one
      // mistake in this CLI that hands somebody else a driver's identity.
      const holder = await store.forDiscordUser(championshipId, args.release)
      if (!holder) {
        process.stderr.write(`No claim held by ${args.release}. Nothing released.\n`)
        return 1
      }
      if (!args.push) {
        process.stdout.write(
          `${args.release} is claimed as "${holder.entrantName}". ` +
            `Re-run with --push to release it.\n`,
        )
        return 0
      }
      if (!args.yes && !(await confirm(`Release "${holder.entrantName}" from ${args.release}?`))) {
        process.stdout.write("Nothing released.\n")
        return 0
      }

      const released = await store.release(championshipId, args.release)
      if (!released) {
        process.stderr.write(`No claim held by ${args.release}. Nothing released.\n`)
        return 1
      }
      process.stdout.write(
        `Released ${args.release}, who was claimed as "${released.entrantName}". ` +
          `That name is free for someone else to claim.\n`,
      )
      return 0
    }

    const claims = await store.list(championshipId)
    if (args.json) {
      process.stdout.write(`${JSON.stringify(claims, null, 2)}\n`)
      return claims.length === 0 ? 1 : 0
    }
    if (claims.length === 0) {
      process.stdout.write(
        `Nobody has claimed a driver yet, so nobody can upload a livery through Discord. ` +
          `Drivers claim themselves with /racer claim.\n`,
      )
      return 1
    }

    for (const c of claims) {
      const hint = await store.handleHint(c.entrantName)
      // The sign-up handle beside the claim, because agreeing and disagreeing
      // look different at a glance and that is the whole verification story.
      const note = !hint
        ? ""
        : hint.handle.toLowerCase() === (c.discordHandle ?? "").toLowerCase()
          ? "   (sign-up agrees)"
          : `   (sign-up says "${hint.handle}")`
      process.stdout.write(
        `  ${c.entrantName.padEnd(20)} ${(c.discordHandle ?? "?").padEnd(20)} ` +
          `${c.discordUserId}${note}\n`,
      )
    }
    process.stdout.write(`\n${claims.length} claimed. Championship: ${championshipId}\n`)
    return 0
  } finally {
    store.close()
  }
}

/**
 * Adds skins collected before champctl to the library. Writes only the local
 * store, and only with --push.
 */
async function importLibrary(args: Args, from: string, originals: string): Promise<number> {
  const path = resolve(from)
  const source = (await stat(path)).isDirectory()
    ? await dirSource(path)
    : zipSource(await readFile(path))
  const stock = await stockFrom(resolve(originals))
  if (stock.size === 0) {
    throw new UsageError(`--stock ${originals}: no <car>/skins/<folder> anywhere in it.`)
  }

  const store = args.push ? await SqliteLiveryStore.open(storePath(args)) : undefined
  let added = 0
  let bytes = 0
  let stockSkins = 0
  let refused = 0
  const noOriginal = new Set<string>()
  try {
    for (const [car, folders] of stock) await store?.setStock(car, [...folders])
    for await (const r of importSkins(source, stock)) {
      if (r.kind === "livery") {
        added += 1
        bytes += r.livery.totalBytes
        process.stdout.write(
          `  ${forMessage(`${r.livery.carModel}/${r.livery.skinFolder}`)}   ` +
            `${r.livery.files.length} files, ${(r.livery.totalBytes / 2 ** 20).toFixed(1)} MB\n`,
        )
        for (const w of r.livery.warnings ?? []) {
          process.stdout.write(`    ${w.name}: ${w.message}\n`)
        }
        await store?.record(LIBRARY, [r.livery], new Date(), "import")
      } else if (r.kind === "stock") {
        stockSkins += 1
      } else if (r.kind === "no original") {
        noOriginal.add(r.skin.carModel)
      } else {
        refused += 1
        process.stdout.write(`  ! ${forMessage(r.reason)}\n`)
      }
    }
  } finally {
    store?.close()
  }

  process.stdout.write(
    `\n${added} skin${added === 1 ? "" : "s"}, ${(bytes / 2 ** 20).toFixed(0)} MB` +
      `; ${stockSkins} left out as stock` +
      `${refused ? `; ${refused} refused` : ""}.\n`,
  )
  for (const dir of source.unreadable) {
    process.stdout.write(`Couldn't list ${forMessage(dir)}, so anything in it was skipped.\n`)
  }
  if (noOriginal.size > 0) {
    const named = [...noOriginal].slice(0, 10).map(forMessage).join(", ")
    const more = noOriginal.size > 10 ? `, and ${noOriginal.size - 10} more` : ""
    process.stdout.write(
      `Left out ${noOriginal.size} car${noOriginal.size === 1 ? "" : "s"} with no original in ` +
        `--stock: ${named}${more}.\n`,
    )
  }
  process.stdout.write(
    args.push
      ? `Added to the library in ${storePath(args)}.\n`
      : `Preview only. Re-run with --push to add these to the library.\n`,
  )
  return added > 0 ? 0 : 1
}

/**
 * The custom skins the server offers for this championship's cars that its
 * carset lacks. Also records those cars, which is what lets the carset include
 * the library's skins for a car nobody has uploaded for yet.
 */
async function reportCoverage(args: Args, championshipId: string): Promise<number> {
  const profile = await loadProfile(args.profile)
  const baseUrl = args.baseUrl ?? profile.acsmBaseUrl
  if (!baseUrl) {
    throw new UsageError(
      `No ACSM base URL. Set acsmBaseUrl in the ${args.profile} profile, or pass --base-url.`,
    )
  }
  const reader = new HttpAcsmReader({ baseUrl })
  const cars = racedCars(await reader.exportChampionship(championshipId))

  const store = await SqliteLiveryStore.open(storePath(args))
  try {
    await store.setCars(championshipId, cars)
    const carset = await store.carset(championshipId)
    const report = []
    for (const car of cars) {
      const onServer = parseCarSkins(await reader.carPage(car))
      report.push(carCoverage(car, onServer, carset, await store.stock(car)))
    }
    process.stdout.write(
      args.json ? `${JSON.stringify(report, null, 2)}\n` : `${renderCoverage(report)}\n`,
    )
    return 0
  } finally {
    store.close()
  }
}

function storePath(args: Args): string {
  return args.store ?? defaultStorePath()
}

/**
 * Writes the carset. Reads the local store and talks to no server at all.
 *
 * Kept a separate path from the apply rather than a flag on it, because the two
 * have nothing in common: this needs no credentials, no championship export and
 * no network, and the thing it produces is for drivers rather than for the
 * server.
 */
async function buildCarsetFile(args: Args, championshipId: string): Promise<number> {
  const store = await SqliteLiveryStore.open(storePath(args))
  try {
    const plan = carsetPlan(championshipId, await store.carset(championshipId))

    if (plan.skins.length === 0) {
      // Exit 1, matching the no-op plan: there is nothing wrong, and there is
      // also no file, so a script should not carry on as though there were.
      process.stderr.write(
        `No liveries recorded for ${championshipId} in ${storePath(args)}. Anything applied ` +
          `before champctl started keeping them, or uploaded through ACSM's own web UI, isn't ` +
          `here — push a pack with --zip and it will be.\n`,
      )
      return 1
    }

    const path = resolve(args.carset as string)
    await mkdir(dirname(path), { recursive: true })

    // Streamed to the file a driver at a time, rather than assembled in the
    // heap and written in one go. Thirty drivers is a few hundred megabytes and
    // this used to hold all of it twice over.
    const handle = createWriteStream(path)
    const result = await writeCarset(handle, plan, (skin) =>
      store.filesFor(skin.storedUnder, skin.carModel, skin.driverName),
    )

    if (args.json) {
      process.stdout.write(
        `${JSON.stringify(
          {
            path,
            digest: plan.digest,
            suggestedFilename: carsetFilename(plan),
            skins: plan.skins.map((s) => ({
              driver: s.driverName,
              car: s.carModel,
              path: s.path,
            })),
            missingPreviews: result.missingPreviews,
            bytes: result.bytes,
          },
          null,
          2,
        )}\n`,
      )
      return 0
    }

    process.stdout.write(
      `${plan.skins.length} ${plan.skins.length === 1 ? "livery" : "liveries"} across ` +
        `${plan.cars.length} ${plan.cars.length === 1 ? "car" : "cars"} → ${path}\n` +
        `Drivers can drop it on Content Manager, or extract it over their Assetto Corsa folder.\n`,
    )
    if (result.missingPreviews.length > 0) {
      // Not a failure. It races fine and looks broken, which is the kind of thing
      // that generates a message on race night if nobody mentions it now.
      process.stdout.write(
        `\nNo preview.jpg for ${result.missingPreviews.join(", ")} — those will show as blank ` +
          `tiles in Content Manager.\n`,
      )
    }
    return 0
  } finally {
    store.close()
  }
}

async function readPack(path: string): Promise<Uint8Array> {
  try {
    return new Uint8Array(await readFile(path))
  } catch (e) {
    throw new UsageError(`Couldn't read ${path}: ${e instanceof Error ? e.message : String(e)}`)
  }
}

/**
 * Credentials, and only for a write.
 *
 * From the environment rather than a flag so they stay out of shell history and
 * out of the process list, same as the other write commands.
 */
async function login(session: AcsmSession): Promise<void> {
  const username = process.env["CHAMPCTL_USERNAME"]
  const password = process.env["CHAMPCTL_PASSWORD"]
  if (!username || !password) {
    throw new UsageError(
      `champctl-liveries needs CHAMPCTL_USERNAME and CHAMPCTL_PASSWORD in the environment to ` +
        `push. A preview needs neither — the championship export is public.`,
    )
  }
  await session.login({ username, password })
}

/** File bytes are not useful in JSON output, and are large. */
function replacer(key: string, value: unknown): unknown {
  return key === "livery" || key === "bytes" ? undefined : value
}

/** Entry point for `bin/champctl-liveries.js` and `npm run liveries`. */
export async function run(argv: readonly string[]): Promise<void> {
  await runCli({ name: "champctl-liveries", usage: USAGE, main }, argv)
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await run(process.argv.slice(2))
}
