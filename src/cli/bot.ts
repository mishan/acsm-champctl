#!/usr/bin/env node
/**
 * champctl-bot — what champctl says in Discord (plan §7).
 *
 * Four commands: the nightly gridmom report, the week's round announcement,
 * the championship standings, and `serve`, which answers `/livery`. The bot holds **no ACSM credentials,
 * ever** — it reads through Public Access and posts a message, and anything
 * that would change a championship is a link into `champctl-serve` that a
 * person clicks under their own login.
 *
 * Exit code is the contract for cron, and it matches gridmom's and the
 * archive's: 0 nothing worth saying, 1 warnings, 2 errors or a championship
 * that couldn't be read, 3 the run itself failed. A timer can decide whether to
 * page anyone without parsing a word of the output.
 */

import { mkdir, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

import { CACHE_FILE, SqliteCache } from "../acsm/cache.js"
import { installedContent } from "../acsm/installed-content.js"
import { AcsmNotJsonError, asMessage, HttpAcsmReader, type AcsmReader } from "../acsm/client.js"
import type { Championship } from "../acsm/types.js"
import { announce, NothingToAnnounce, RoundRefused, type Announcement } from "../bot/announce.js"
import { INCIDENT_COMMAND, INFO_COMMAND, LIVERY_COMMANDS, SEASON_COMMAND } from "../bot/commands.js"
import { contentCommand } from "../bot/content.js"
import { GatewayTransport } from "../bot/discord.js"
import { type FinishedChampionships, SqliteFinishedStore } from "../bot/finished.js"
import { LiveryRouter, liveryRouterSettings } from "../bot/livery-router.js"
import { currentChampionship, tellStalePinOnce } from "../bot/current.js"
import { AcsmAccessAlarm } from "../bot/acsm-access.js"
import { carsetUrl } from "../bot/livery.js"
import { nightlyMessages, splitMessage, standingsMessage } from "../bot/message.js"
import { QualiCall } from "../bot/quali-call.js"
import { RecorderAlertPoster } from "../bot/recorder-alerts.js"
import { SqliteRecorderAlerts } from "../spectator/alerts.js"
import { SqliteRestartStore, Watchdog } from "../bot/health.js"
import { type PostedRounds, StandingsWatch } from "../bot/standings-watch.js"
import { findingsAtOrAbove, nightly, type NightlyEntry } from "../bot/nightly.js"
import {
  compareStandings,
  computeStandings,
  isUnscorable,
  parseStandings,
  parseStandingsPage,
  type Standings,
} from "../bot/standings.js"
import { BotError, RecordingTransport, type DiscordTransport } from "../bot/transport.js"
import {
  finishedAt,
  postPodium,
  postPodiumIfRaced,
  previewWarning,
  skinsWithoutPreview,
  postRecentPodiums,
  type TrophyDeps,
  type TrophyOutcome,
  type TrophyPost,
} from "../bot/trophies.js"
import { SqliteTrophyStore } from "../bot/trophy-store.js"
import { IncidentRouter } from "../incidents/router.js"
import { SqliteIncidentStore } from "../incidents/store.js"
import { SeasonRouter } from "../season/router.js"
import { SqliteSeasonStore } from "../season/store.js"
import { ChampionshipInfo, InfoRouter } from "../info/post.js"
import { SqliteInfoStore } from "../info/store.js"
import { SqliteRacersStore } from "../racers/store.js"
import { RacersWatch } from "../racers/watch.js"
import type { Severity } from "../gridmom/finding.js"
import { DEFAULT_MIN_SEVERITY } from "../gridmom/report.js"
import { SqliteClaimStore } from "../liveries/claims.js"
import { racedCars } from "../liveries/coverage.js"
import { defaultStorePath } from "../sqlite.js"
import { SqliteSubmissionQueue } from "../liveries/queue.js"
import { SqliteLiveryStore } from "../liveries/store.js"
import { SqliteTokenStore } from "../liveries/upload-token.js"
import { loadProfile } from "../profile/load.js"
import type { LeagueProfile } from "../profile/types.js"
import { defaultProfile, loadPits, reportUsageError, runCli, UsageError } from "./args.js"

const USAGE = `champctl-bot — champctl's voice in Discord

Usage:
  champctl-bot report                       check every championship, post what's wrong
  champctl-bot announce <champ-id> [round]  post the next round's details
  champctl-bot standings <champ-id>         post the championship standings
  champctl-bot trophies                     post the podium of each championship
                                            that finished this week, once
  champctl-bot trophy <champ-id>            post one championship's podium now
  champctl-bot serve                        answer /livery until stopped, and
                                            move Pit Lane to Race Control when
                                            qualifying starts

Options:
  --profile <id|path>   league profile (default: $CHAMPCTL_PROFILE, else batl)
  --channel <id>        override the channel this command posts to
  --pits <path>         track pit table JSON
                        (default: $CHAMPCTL_PITS, else data/track-pits.json)
  --min <severity>      ERROR | WARN | INFO     (default: WARN)   [report]
  --suppress <codes>    comma-separated finding codes or prefixes  [report]
  --all                 include championships already fully raced   [report]
  --source <where>      endpoint | export | auto  (default: auto) [standings]
                        endpoint is Server Manager's own standings: standings.json,
                        else the championship page's standings tab
  --dry-run             print what would be posted; talk to nobody
  --out <dir>           with --dry-run, save the podium images here  [trophy, trophies]
  --days <n>            how recently a championship must have finished
                        (default: 7)                                  [trophies]
  --store <path>        queue, claims and tokens, shared with champctl-liveries
                        (default: $CHAMPCTL_STORE, else data/liveries/liveries.db)
  --register-only       publish the slash commands and exit, without serving
  --base-url <url>      override the profile's ACSM base URL
  --no-cache            bypass the on-disk response cache
  --now <iso>           pretend it is this time           [report, announce]
  -h, --help            this

Exit codes:
  0  nothing worth reporting / posted fine
  1  warnings only                                                  [report]
     the two standings sources disagreed, or ACSM's was unreadable  [standings]
  2  at least one error, or something couldn't be read
  3  the run itself failed

report posts to discord.adminChannelId; announce and standings post to
discord.announceChannelId, which is the channel drivers read; trophy and
trophies post to discord.trophyChannelId.

trophies remembers what it posted, in the database --store names, so it posts
each championship's podium once however often it runs. trophy <champ-id> posts
whether or not it has before.

announce and standings are one-shot: they post once and exit, so cron decides
when a round gets announced and champctl keeps no record of having done it.

The serve command takes drivers' liveries and writes them to the local queue.
It cannot put them on the game server: that is champctl-liveries --drain, the
process holding the credentials. Uploads apply by themselves only while
--drain --watch is running, and the bot checks that rather than assuming it.

With discord.qualiVoiceMove in the profile, serve also watches each round's
export from shortly before quali and, once ACSM says qualifying has started,
moves everyone in fromChannelId to toChannelId. The bot needs Move Members.
With discord.postStandingsWhenRaced, serve posts a championship's standings to
discord.announceChannelId once a round's event has finished, every session of
it, and after the last round the podium to discord.trophyChannelId.

The bot token comes from CHAMPCTL_DISCORD_TOKEN and is never a flag — a flag
lands in shell history and in every ps listing on the box. There is deliberately
no way to give this command ACSM credentials.
`

/** Identifies bot traffic in ACSM's logs, distinctly from gridmom's and the archive's. */
export const BOT_USER_AGENT = "acsm-champctl/0.1 (bot)"

/** The token's only home. Read here so nothing else has to know the name. */
export const TOKEN_ENV = "CHAMPCTL_DISCORD_TOKEN"

/** Where standings are allowed to come from. See `src/bot/standings.ts`. */
export type StandingsSourceOption = "endpoint" | "export" | "auto"

interface Args {
  command: string
  championshipId?: string
  round?: number
  profile: string
  channel?: string
  pits?: string
  min?: Severity
  suppress: string[]
  store?: string
  registerOnly: boolean
  all: boolean
  source: StandingsSourceOption
  dryRun: boolean
  out?: string
  days?: number
  baseUrl?: string
  cache: boolean
  now?: Date
  help: boolean
}

/** Channel keys a command may post to. Named so neither can be typed as a string. */
type ChannelKey = "adminChannelId" | "announceChannelId" | "trophyChannelId"

interface CommandShape {
  /** Positionals it must be given. */
  required: number
  /** Positionals it may be given at most. */
  positionals: number
  /** Where it posts. Absent for serve, which reads the admin channel itself. */
  channel?: ChannelKey
}

/**
 * Every command: its positionals, and which channel it posts to.
 *
 * One table rather than two. The channel used to be decided by a separate
 * `command === "report"` test, which is the shape that drifts — and here it
 * drifted in the dangerous direction, since anything that was not "report"
 * came back as the league's channel.
 */
const COMMANDS: Record<string, CommandShape> = {
  report: { required: 0, positionals: 0, channel: "adminChannelId" },
  announce: { required: 1, positionals: 2, channel: "announceChannelId" },
  standings: { required: 1, positionals: 1, channel: "announceChannelId" },
  trophy: { required: 1, positionals: 1, channel: "trophyChannelId" },
  trophies: { required: 0, positionals: 0, channel: "trophyChannelId" },
  serve: { required: 0, positionals: 0 },
}

/**
 * A command's entry, or undefined for anything that isn't one.
 *
 * Own properties only. `COMMANDS["constructor"]` is Object's constructor, not
 * undefined, so a plain lookup took "constructor", "toString" and "__proto__"
 * for commands — and `channelFor` resolved them to `discord.undefined`.
 */
function commandShape(name: string): CommandShape | undefined {
  return Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined
}

export function parseArgs(argv: readonly string[]): Args {
  const args: Args = {
    command: "",
    profile: defaultProfile(),
    suppress: [],
    registerOnly: false,
    all: false,
    source: "auto",
    dryRun: false,
    cache: true,
    help: false,
  }

  const rest: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    const next = (): string => {
      const v = argv[++i]
      if (v === undefined) throw new UsageError(`${a} needs a value`)
      return v
    }
    switch (a) {
      case "-h":
      case "--help":
        args.help = true
        break
      case "--profile":
        args.profile = next()
        break
      case "--channel":
        args.channel = next()
        break
      case "--pits":
        args.pits = next()
        break
      case "--min":
        args.min = parseSeverity(next())
        break
      case "--suppress":
        args.suppress.push(
          ...next()
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
        )
        break
      case "--all":
        args.all = true
        break
      case "--source":
        args.source = parseSource(next())
        break
      case "--out":
        args.out = next()
        break
      case "--days": {
        const v = next()
        const n = Number(v)
        if (!Number.isInteger(n) || n < 1)
          throw new UsageError(`--days must be a whole number of days, not ${v}`)
        args.days = n
        break
      }
      case "--dry-run":
        args.dryRun = true
        break
      case "--store":
        args.store = next()
        break
      case "--register-only":
        args.registerOnly = true
        break
      case "--base-url":
        args.baseUrl = next()
        break
      case "--no-cache":
        args.cache = false
        break
      case "--now": {
        const d = new Date(next())
        if (Number.isNaN(d.getTime())) throw new UsageError(`--now must be an ISO timestamp`)
        args.now = d
        break
      }
      // A token on the command line is readable by every process on the
      // machine and lands in shell history, so the flag people will reach for
      // says no rather than being quietly absent.
      case "--token":
      case "--discord-token":
        throw new UsageError(
          `${a} is not a thing. Put the bot token in ${TOKEN_ENV} — a token in a command line ` +
            `is in your shell history and in every ps listing on the box.`,
        )
      default:
        if (a.startsWith("-")) throw new UsageError(`Unknown option ${a}`)
        rest.push(a)
    }
  }

  args.command = rest[0] ?? ""

  const shape = commandShape(args.command)
  if (args.command && shape === undefined) throw new UsageError(`Unknown command ${args.command}`)

  if (args.command === "serve") {
    // serve is a live service, and there is nothing it can do without logging
    // in and answering people. It honoured neither flag — --dry-run registered
    // commands for real — so both are refused rather than quietly ignored.
    if (args.dryRun) {
      throw new UsageError(
        "serve has no dry run: it would still log in and answer drivers. " +
          "--register-only checks the wiring and exits.",
      )
    }
    if (args.channel) {
      throw new UsageError(
        "serve takes no --channel: its notices go to discord.adminChannelId in the profile.",
      )
    }
  }

  const positionals = rest.slice(1)
  if (shape && positionals.length > shape.positionals) {
    const extra = positionals.slice(shape.positionals).map((x) => JSON.stringify(x))
    throw new UsageError(
      `${args.command} takes ${shape.positionals === 0 ? "no arguments" : `at most ${shape.positionals}`}, ` +
        `but got ${extra.join(", ")}. Did that belong to an option, such as --channel?`,
    )
  }

  // Here rather than when the command runs, which was after the profile, the
  // channel and the Discord login — so the first error was about a channel
  // nobody had got to yet. Not under --help, which should just print the usage.
  if (shape && !args.help && positionals.length < shape.required) {
    throw new UsageError(`${args.command} needs a championship id`)
  }

  if (positionals[0] !== undefined) args.championshipId = positionals[0]
  if (positionals[1] !== undefined) args.round = parseRound(positionals[1])

  return args
}

function parseSource(v: string): StandingsSourceOption {
  if (v === "endpoint" || v === "export" || v === "auto") return v
  throw new UsageError(`--source must be endpoint, export or auto`)
}

function parseSeverity(v: string): Severity {
  const up = v.toUpperCase()
  if (up === "ERROR" || up === "WARN" || up === "INFO") return up
  throw new UsageError(`--min must be ERROR, WARN or INFO`)
}

/**
 * A round number, 1-based, as a league counts them.
 *
 * Rejected rather than coerced: `Number("2nd")` is NaN and `parseInt("2nd")` is
 * 2, and a command that quietly announced round 2 because someone typed the
 * round they meant in words is worse than one that says what it wanted.
 */
function parseRound(v: string): number {
  // Digits first, then Number. Number alone reads "0x2", "1e1" and " 2 ", so
  // this coerced after all — "1e1" announced round 10.
  const n = /^\d+$/.test(v) ? Number(v) : Number.NaN
  if (!Number.isInteger(n) || n < 1) {
    throw new UsageError(`Round must be a whole number from 1, not ${JSON.stringify(v)}`)
  }
  return n
}

/**
 * 2 beats 1 beats 0, and a championship nobody could read counts as a 2.
 *
 * The archive's rule, for the archive's reason: a night that reported cleanly
 * on eleven championships and could not reach the twelfth has something for a
 * person to look at, and "clean" is the wrong word for it.
 */
export function exitCodeFor(counts: Record<Severity, number>, failed: number): number {
  if (counts.ERROR > 0 || failed > 0) return 2
  return counts.WARN > 0 ? 1 : 0
}

/**
 * Which channel a command posts to, and the profile key that configures it.
 *
 * gridmom goes to the admins; announcements and standings go to the league.
 * Resolved per command with **no fallback between them**, and that is the
 * safety property rather than a tidiness one: gridmom quotes the entry list, so
 * a report falling back to the announce channel would tell everyone which three
 * drivers are about to be dropped from the grid. Refusing with "set
 * discord.adminChannelId" is the correct outcome for a half-configured profile.
 *
 * A command with no entry in `COMMANDS` is refused rather than defaulted. This
 * asked `command === "report"` and treated everything else as an announcement,
 * so the fallback it exists to prevent was one typo away: any string that was
 * not exactly "report" resolved to the channel the whole league reads.
 */
export function channelFor(
  command: string,
  profile: LeagueProfile,
): { id: string | undefined; key: ChannelKey } {
  const known = commandShape(command)
  if (!known) throw new UsageError(`Unknown command ${command}`)
  if (!known.channel) throw new UsageError(`${command} doesn't post to a channel of its own`)
  return { id: profile.discord?.[known.channel], key: known.channel }
}

export function describe(entry: NightlyEntry): string {
  const who = entry.name ? `${entry.name} (${entry.championshipId})` : entry.championshipId
  switch (entry.kind) {
    case "checked": {
      const { ERROR, WARN } = entry.report.counts
      return `checked    ${who} — ${ERROR} errors, ${WARN} warnings`
    }
    case "finished":
      return `finished   ${who} — every round has been raced`
    case "failed":
      return `FAILED     ${who} — ${entry.error}`
    default: {
      const never: never = entry
      return String(never)
    }
  }
}

export async function main(argv: readonly string[]): Promise<number> {
  try {
    return await runCommand(argv)
  } catch (e) {
    if (e instanceof UsageError) return reportUsageError(e, USAGE)
    if (e instanceof BotError) {
      process.stderr.write(`${e.message}\n`)
      return 3
    }
    throw e
  }
}

async function runCommand(argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv)

  if (args.help || !args.command) {
    process.stdout.write(USAGE)
    return args.help ? 0 : 3
  }
  if (args.command === "serve") return await serve(args)

  const profile = await loadProfile(args.profile)
  const baseUrl = args.baseUrl ?? profile.acsmBaseUrl
  if (!baseUrl) {
    throw new UsageError(
      `No ACSM base URL. Set acsmBaseUrl in the ${args.profile} profile, or pass --base-url.`,
    )
  }

  const configured = channelFor(args.command, profile)
  const channelId = args.channel ?? configured.id
  // Refused before a single request goes out. A job that walks a whole server
  // and then finds it has nowhere to say so has spent the league's rate limit
  // to produce nothing.
  if (!channelId && !args.dryRun) {
    throw new UsageError(
      `No Discord channel. Set discord.${configured.key} in the ${args.profile} profile, pass ` +
        `--channel, or use --dry-run to see what would be posted.`,
    )
  }

  return await withResources(
    {
      transport: async () => (args.dryRun ? new RecordingTransport() : connect()),
      cache: async () =>
        args.cache ? SqliteCache.open({ path: resolve(process.cwd(), CACHE_FILE) }) : undefined,
    },
    async (transport, cache) => {
      const reader: AcsmReader = new HttpAcsmReader({
        baseUrl,
        userAgent: BOT_USER_AGENT,
        ...(cache ? { cache } : {}),
      })

      // Named for the transport's errors. No test sees this wiring: the dry-run
      // transport never fails a channel, and a real one needs a login. What the
      // transport does with it is covered in test/bot-gateway.test.ts.
      const source = args.channel
        ? "--channel"
        : `discord.${configured.key} in the ${args.profile} profile`
      const post = async (messages: readonly string[]): Promise<void> => {
        for (const content of messages) {
          // `channelId` is non-empty here for a real post; a dry run records
          // whatever it was given and prints it afterwards.
          await transport.post({ channelId: channelId ?? "(dry run)", content, source })
        }
        if (args.dryRun) for (const m of messages) process.stdout.write(`${m}\n\n`)
      }

      switch (args.command) {
        case "report":
          return await runReport(reader, profile, args, post)
        case "announce":
          return await runAnnounce(reader, profile, args, post)
        case "standings":
          return await runStandings(reader, args, baseUrl, post)
        case "trophy":
        case "trophies":
          return await runTrophies(reader, profile, args, baseUrl, async (message) => {
            await transport.post({ channelId: channelId ?? "(dry run)", source, ...message })
          })
        default:
          throw new UsageError(`Unknown command ${args.command}`)
      }
    },
  )
}

/**
 * The trophy-room commands.
 *
 * A dry run posts nothing and records nothing — it prints what it would say,
 * and saves the images under --out to look at — so it can be run against a
 * league's real manager as often as anyone likes.
 */
export async function runTrophies(
  reader: AcsmReader,
  profile: LeagueProfile,
  args: Args,
  baseUrl: string,
  send: (message: TrophyPost) => Promise<void>,
): Promise<number> {
  const store = await SqliteTrophyStore.open(args.store ?? defaultStorePath())
  try {
    const deps: TrophyDeps = {
      reader,
      timezone: profile.schedule.timezone,
      fetchAsset: (path) => fetchAsset(baseUrl, path),
      post: async (message) => {
        await send(message)
        if (args.dryRun) {
          process.stdout.write(`${message.content}\n`)
          for (const f of message.files) {
            if (args.out) {
              await mkdir(args.out, { recursive: true })
              await writeFile(join(args.out, f.name), f.data)
              process.stdout.write(`  ${join(args.out, f.name)}\n`)
            } else {
              process.stdout.write(`  ${f.name} (${f.data.length} bytes; --out to save it)\n`)
            }
          }
        }
      },
      posted: (id) => store.posted(id),
      record: (id, cls) => {
        if (!args.dryRun) store.record(id, cls, new Date())
      },
    }

    const outcomes =
      args.command === "trophy"
        ? [
            await (async () => {
              const id = requireChampionshipId(args, "trophy")
              const c = await reader.exportChampionship(id).catch(() => undefined)
              const at = c ? finishedAt(c) : undefined
              return postPodium(deps, id, c?.Name?.trim() || id, true, at)
            })(),
          ]
        : await postRecentPodiums(deps, args.now ?? new Date(), args.days)

    for (const o of outcomes) {
      const who =
        o.name && o.name !== o.championshipId ? `${o.name} (${o.championshipId})` : o.championshipId
      switch (o.kind) {
        case "posted":
          process.stdout.write(
            `${args.dryRun ? "would post" : "posted    "} ${who}${o.classes.some(Boolean) ? ` — ${o.classes.join(", ")}` : ""}\n`,
          )
          break
        case "already":
          process.stdout.write(`already    ${who}\n`)
          break
        case "no-podium":
          process.stdout.write(`no podium  ${who} — ACSM shows no finishers for it yet\n`)
          break
        case "failed":
          process.stderr.write(`FAILED     ${who} — ${o.error}\n`)
          break
      }
    }
    if (outcomes.length === 0) process.stdout.write("No championship finished in that time.\n")
    return outcomes.some((o) => o.kind === "failed") ? 2 : 0
  } finally {
    store.close()
  }
}

/**
 * A public file on the manager — a skin preview — or undefined.
 *
 * Undefined rather than an error: one driver's missing preview draws as an
 * empty panel, and shouldn't cost the other two their trophy.
 */
async function fetchAsset(baseUrl: string, path: string): Promise<Uint8Array | undefined> {
  try {
    const res = await fetch(new URL(path, baseUrl), {
      headers: { "User-Agent": BOT_USER_AGENT },
      signal: AbortSignal.timeout(30_000),
    })
    return res.ok ? new Uint8Array(await res.arrayBuffer()) : undefined
  } catch {
    return undefined
  }
}

/**
 * Opens both, runs the job, and closes whatever managed to open.
 *
 * Both acquisitions are inside the guard, not just the second. The cache used
 * to be opened after the gateway and outside it, so a cache that wouldn't open
 * — a full disk, a `.cache` nobody can write — left a signed-in client that
 * nothing destroyed. A half-open client keeps the process alive on its
 * reconnect timer, so the CLI hung rather than exiting non-zero, which from
 * cron reads as a nightly job that is merely slow. `GatewayTransport.login`
 * destroys the client on a failed login for the same reason.
 */
export async function withResources<C extends { close: () => void }, T>(
  open: { transport: () => Promise<DiscordTransport>; cache: () => Promise<C | undefined> },
  use: (transport: DiscordTransport, cache: C | undefined) => Promise<T>,
): Promise<T> {
  let transport: DiscordTransport | undefined
  let cache: C | undefined
  try {
    transport = await open.transport()
    cache = await open.cache()
    return await use(transport, cache)
  } finally {
    await transport?.close()
    cache?.close()
  }
}

type Post = (messages: readonly string[]) => Promise<void>

async function runReport(
  reader: AcsmReader,
  profile: LeagueProfile,
  args: Args,
  post: Post,
): Promise<number> {
  const report = await nightly(reader, {
    profile,
    pits: await loadPits(args.pits),
    includeFinished: args.all,
    suppress: args.suppress,
    ...(args.now ? { now: args.now } : {}),
    onProgress: (entry) => process.stderr.write(`${describe(entry)}\n`),
  })

  // Resolved once, used twice. These two decide different things — what goes in
  // the channel, and what cron is told the night was like — and they have to be
  // the same number. Reading the default separately at each call site is how
  // they drift, silently and in both directions: a bot that posts warnings and
  // exits 0, or one that exits 1 having said nothing.
  const minSeverity = args.min ?? DEFAULT_MIN_SEVERITY
  const messages = nightlyMessages(report, { minSeverity })
  await post(messages)

  const parts = [`${report.checked} checked`]
  if (report.finished) parts.push(`${report.finished} already run`)
  if (report.failed) parts.push(`${report.failed} failed`)
  parts.push(`${messages.length} ${messages.length === 1 ? "message" : "messages"}`)
  process.stdout.write(`${parts.join(", ")}\n`)

  return exitCodeFor(findingsAtOrAbove(report, minSeverity), report.failed)
}

async function runAnnounce(
  reader: AcsmReader,
  profile: LeagueProfile,
  args: Args,
  post: Post,
): Promise<number> {
  const id = requireChampionshipId(args, "announce")

  let championship: Championship
  try {
    championship = await reader.exportChampionship(id)
  } catch (e) {
    // 2, which is what the usage promises for something that couldn't be read.
    // Left to runCli it was a 3, "the run itself failed" — the code a timer
    // pages somebody over, for what is usually a mistyped id.
    const why = e instanceof Error ? e.message : String(e)
    process.stderr.write(`Couldn't read championship ${id}: ${why}\n`)
    return 2
  }

  let announcement: Announcement
  try {
    announcement = announce(championship, {
      profile,
      baseUrl: args.baseUrl ?? profile.acsmBaseUrl ?? "",
      now: args.now ?? new Date(),
      ...(args.round === undefined ? {} : { round: args.round }),
    })
  } catch (e) {
    // Not an error. A season that has finished is the ordinary end state, and a
    // cron entry that exits 3 every week after the last race is one people
    // silence rather than fix.
    if (e instanceof NothingToAnnounce) {
      process.stdout.write(`${e.message}\n`)
      return 0
    }
    // Somebody asked for a round by number and it can't be announced. This
    // shared the branch above and exited 0, so a typo'd round read to cron as a
    // successful post.
    if (e instanceof RoundRefused) {
      process.stderr.write(`${e.message}\n`)
      return 2
    }
    throw e
  }

  await post([announcement.content])
  process.stdout.write(`Announced round ${announcement.round}.\n`)
  return 0
}

/** Exported for the tests, like `resolveStandings` and for the same reason. */
export async function runStandings(
  reader: AcsmReader,
  args: Args,
  baseUrl: string,
  post: Post,
): Promise<number> {
  const id = requireChampionshipId(args, "standings")

  let championship: Championship | undefined
  try {
    championship = await reader.exportChampionship(id)
  } catch (e) {
    // Under --source endpoint the export is only for the championship's name,
    // and losing it costs the heading, not the table. Anywhere else it is what
    // the standings come from or are checked against, so this is 2 — "couldn't
    // be read" — rather than the 3 that escaping to runCli made it.
    if (args.source !== "endpoint") {
      process.stderr.write(`Couldn't read championship ${id}: ${asMessage(e)}\n`)
      return 2
    }
    process.stderr.write(`Couldn't read championship ${id} (${asMessage(e)}); naming it by id.\n`)
  }
  const subject = championship?.Name?.trim() || id

  const resolved = await resolveStandings(reader, championship, id, args, baseUrl)
  if (!resolved) {
    process.stderr.write(`No standings for ${subject}.\n`)
    return 2
  }

  const messages = standingsMessage(subject, resolved)
  // Said in its own words rather than as "Posted 0 messages", which is what a
  // shape champctl had misread used to look like from cron. Nobody having
  // scored yet is a real state — week one, every season — and it should not
  // read the same as a bug.
  if (messages.length === 0) {
    process.stdout.write(`Nobody has scored in ${subject} yet, so there is nothing to post.\n`)
    return resolved.warned ? 1 : 0
  }

  await post(messages)
  process.stdout.write(
    `${args.dryRun ? "Would post" : "Posted"} ${messages.length} ${messages.length === 1 ? "message" : "messages"} from the ${resolved.source}.\n`,
  )
  // 1 when the post went out but something about it needs a person: the two
  // sources disagreed, or ACSM answered in a shape champctl can't read. Said
  // only on stderr, it exited 0, and from cron nobody sees stderr — so the
  // cross-check that keeps the fallback honest was reporting to no one.
  return resolved.warned ? 1 : 0
}

/**
 * Standings from wherever `--source` allows, and the cross-check between them.
 *
 * Under `auto` the endpoint wins and the export is computed anyway, purely so
 * the two can be compared — see `compareStandings` for why that is worth a
 * request champctl already has cached. The disagreement goes to stderr, never
 * to the channel, and into `warned`, which is the exit code.
 */
export async function resolveStandings(
  reader: AcsmReader,
  championship: Championship | undefined,
  id: string,
  args: Args,
  baseUrl: string,
): Promise<ResolvedStandings | undefined> {
  // Undefined means the export is not on the table at all, which only
  // `--source endpoint` asks for — the one case where `runStandings` carries on
  // without the export, too. Every other path either answers from it or checks
  // the endpoint against it.
  const computed =
    args.source === "endpoint" || championship === undefined
      ? undefined
      : computeStandings(championship)

  if (computed && args.source === "export") {
    if (isUnscorable(computed)) {
      process.stderr.write(`champctl can't work these standings out: ${computed.reason}\n`)
      return undefined
    }
    return { source: "export", classes: computed, warned: false }
  }

  let warned = false
  let fromAcsm: Standings | undefined
  try {
    const parsed = parseStandings(await reader.standings(id))
    if (parsed) fromAcsm = { source: "endpoint", classes: parsed }
    else {
      warned = true
      // The endpoint answered with something champctl doesn't recognise. Worth
      // saying loudly: its shape has never been measured, and this is the only
      // moment anyone would find out it changed.
      process.stderr.write(
        `${baseUrl} answered standings.json in a shape champctl doesn't recognise. ` +
          `Run npm run recon:standings against it and send the output.\n`,
      )
    }
  } catch (e) {
    // A 404 is an OSS build, and on the Premium build a logged-out request is
    // redirected to the home page — which the bot, holding no ACSM login by
    // design, always is. Either way the championship page is next.
    process.stderr.write(
      e instanceof AcsmNotJsonError
        ? "standings.json wants a login on this build; reading the championship page instead.\n"
        : `standings.json didn't answer (${asMessage(e)}).\n`,
    )
  }

  if (!fromAcsm) {
    try {
      const parsed = parseStandingsPage(await reader.championshipPage(id))
      if (parsed === "unrecognised") {
        warned = true
        process.stderr.write(
          `The standings on ${baseUrl}'s championship page aren't laid out the way champctl ` +
            `expects, so they weren't used.\n`,
        )
      } else if (parsed !== "absent") {
        fromAcsm = { source: "page", classes: parsed }
      }
    } catch (e) {
      process.stderr.write(`The championship page didn't answer (${asMessage(e)}).\n`)
    }
  }

  // What happens next depends on what this run is allowed to fall back to, and
  // this once said "using the export" even under `--source endpoint`, which
  // forbids exactly that — describing the opposite of what it then did.
  if (!fromAcsm) {
    process.stderr.write(
      args.source === "endpoint"
        ? "Server Manager's own standings weren't readable, and --source endpoint rules out the export.\n"
        : "Server Manager's own standings weren't readable; using the export.\n",
    )
  }

  if (fromAcsm && computed) {
    if (isUnscorable(computed)) {
      // Said out loud rather than passed over. The cross-check is the thing
      // keeping the fallback honest, so a run where it could not happen has to
      // say so — silence here reads as the two sources agreeing. BATL's own
      // 2x20 is this case on every run.
      process.stderr.write(`not comparable: ${computed.reason}\n`)
    } else {
      for (const line of compareStandings(fromAcsm.classes, computed)) {
        process.stderr.write(`disagreement: ${line}\n`)
        warned = true
      }
    }
  }

  if (fromAcsm) return { ...fromAcsm, warned }
  if (!computed) return undefined

  if (isUnscorable(computed)) {
    process.stderr.write(`champctl can't work these standings out either: ${computed.reason}\n`)
    return undefined
  }
  return { source: "export", classes: computed, warned }
}

/** Standings to post, and whether anything about them needs a person to look. */
export interface ResolvedStandings extends Standings {
  warned: boolean
}

/**
 * The id, narrowed. `parseArgs` has already refused a command missing it, so
 * the throw is unreachable from the CLI; it stays for the type, not as a check.
 */
function requireChampionshipId(args: Args, command: string): string {
  if (!args.championshipId) throw new UsageError(`${command} needs a championship id`)
  return args.championshipId
}

/** Shows at startup that a restart isn't reading every finished championship again. */
function skipping(finished: FinishedChampionships): string {
  return `Skipping ${finished.all().size} finished championships.`
}

/**
 * Answers `/livery` until something stops the process
 * (docs/discord-livery-upload.md §3).
 *
 * The last mile, and it changes nothing about what the bot may do. It opens the
 * queue, the claims and the tokens — all local SQLite — and a *read-only* ACSM
 * reader for the entry list, which needs no login because the export is public.
 * There is still no way to give this process credentials, and
 * `test/bot.test.ts` walks the module graph to keep it that way.
 */
async function serve(args: Args): Promise<number> {
  const profile = await loadProfile(args.profile)
  const baseUrl = args.baseUrl ?? profile.acsmBaseUrl
  if (!baseUrl) {
    throw new UsageError(
      `No ACSM base URL. Set acsmBaseUrl in the ${args.profile} profile, or pass --base-url.`,
    )
  }

  const guildId = profile.discord?.guildId
  if (!guildId) {
    // Refused before connecting. A bot that logs in and then has nowhere to
    // publish its commands sits there looking healthy and answering nothing.
    throw new UsageError(
      `No Discord server. Set discord.guildId in the ${args.profile} profile — /livery is ` +
        `registered per server, not globally, so it needs to know which one.`,
    )
  }
  if (!profile.discord?.livery) {
    throw new UsageError(
      `This profile has no discord.livery section, so the league hasn't turned livery uploads ` +
        `on. Add one — an empty object accepts uploads from anyone, anywhere, which is probably ` +
        `not what you want.`,
    )
  }

  const storePath = args.store ?? defaultStorePath()
  const claims = await SqliteClaimStore.open(storePath)
  const queue = await SqliteSubmissionQueue.open(storePath)
  const tokens = await SqliteTokenStore.open(storePath)
  const liveries = await SqliteLiveryStore.open(storePath)
  const incidentSettings = profile.discord.incidents
  // The recordings to report from and the AC files to measure them with:
  // checked before connecting, like the guild, so a misconfigured bot fails
  // here rather than on the first report.
  const recordings = process.env["CHAMPCTL_RECORDINGS"]
  const acRoot = process.env["CHAMPCTL_AC_ROOT"]
  if (incidentSettings && (!recordings || !acRoot)) {
    throw new UsageError(
      "discord.incidents needs CHAMPCTL_RECORDINGS, where the race recorder writes, and " +
        "CHAMPCTL_AC_ROOT, the copied car and track files.",
    )
  }
  const incidentStore = incidentSettings ? await SqliteIncidentStore.open(storePath) : undefined
  const seasonSettings = profile.discord.season
  const seasonStore = seasonSettings ? await SqliteSeasonStore.open(storePath) : undefined
  const racers = profile.discord.racers
  const racersStore = racers ? await SqliteRacersStore.open(storePath) : undefined
  const finished = await SqliteFinishedStore.open(storePath)
  const trophies = await SqliteTrophyStore.open(storePath)
  const infoSettings = profile.discord.info
  const infoStore = infoSettings ? await SqliteInfoStore.open(storePath) : undefined
  const restarts = await SqliteRestartStore.open(storePath)
  const recorderAlerts = await SqliteRecorderAlerts.open(storePath)
  const contentCache = args.cache
    ? await SqliteCache.open({ path: resolve(process.cwd(), CACHE_FILE) })
    : undefined
  const wait = restarts.waitMs()
  if (wait > 0) {
    process.stderr.write(`Gave up last time; waiting ${wait / 60_000} min before starting.\n`)
    await new Promise((r) => setTimeout(r, wait))
  }
  const startedAt = Date.now()
  const watchdog = new Watchdog()
  const voice = profile.discord.qualiVoiceMove
  const transport = await connect({ voice: voice !== undefined })
  let stopQualiCall = async () => {}
  let stopStandings = async () => {}
  let stopPolls = async () => {}
  let stopRacers = async () => {}
  let stopInfo = async () => {}
  let stopRecorderAlerts = async () => {}

  try {
    if (!(transport instanceof GatewayTransport)) {
      throw new BotError("serve needs a real Discord connection.")
    }
    await transport.registerCommands(guildId, [
      ...LIVERY_COMMANDS,
      ...(incidentSettings ? [INCIDENT_COMMAND] : []),
      ...(seasonSettings ? [SEASON_COMMAND] : []),
      ...(infoSettings ? [INFO_COMMAND] : []),
    ])
    process.stderr.write(`Registered /livery in ${guildId}.\n`)
    if (args.registerOnly) return 0

    const postedRounds = profile.discord.postStandingsWhenRaced
      ? posted(finished.for("standings-posted"))
      : undefined

    // One reader, so the livery path and the quali watch share a rate limit.
    const access = new AcsmAccessAlarm({
      log: (line) => process.stderr.write(`${new Date().toISOString()} ${line}\n`),
      notify: async (content) => {
        const channelId = profile.discord?.adminChannelId
        if (channelId) {
          await transport.post({
            channelId,
            content,
            source: "discord.adminChannelId in the profile",
          })
        }
      },
    })
    const reader = new HttpAcsmReader({
      baseUrl,
      userAgent: BOT_USER_AGENT,
      fetch: access.fetch(globalThis.fetch.bind(globalThis)),
    })
    // The same held list champctl web reads, through the cache file both keep.
    const installed = installedContent({
      baseUrl,
      userAgent: BOT_USER_AGENT,
      ...(contentCache ? { cache: contentCache } : {}),
      log: (line) => process.stderr.write(`${new Date().toISOString()} ${line}\n`),
      // champctl web's daily read, or the bot's own, found to have changed something.
      onChange: (said) => {
        process.stderr.write(`${new Date().toISOString()} ${said}\n`)
        const channelId = profile.discord?.botLogChannelId
        if (!channelId) return
        void (async () => {
          for (const content of splitMessage(said)) {
            await transport.post({
              channelId,
              content,
              source: "discord.botLogChannelId in the profile",
            })
          }
        })().catch((e: unknown) => {
          process.stderr.write(`Couldn't post a content change: ${(e as Error).message}\n`)
        })
      },
    })
    void installed.warm()
    // Every minute, for a newer copy champctl web read, so its changes are
    // posted then rather than whenever someone next nominates. A change made
    // while the bot was down is taken at its start without a post.
    setInterval(() => installed.peek(), 60_000).unref()
    const livery = profile.discord.livery
    const stalePin = tellStalePinOnce((content) => {
      process.stderr.write(`${content}\n`)
      const channelId = profile.discord?.adminChannelId
      if (channelId) {
        transport
          .post({ channelId, content, source: "discord.adminChannelId in the profile" })
          .catch((e: unknown) => process.stderr.write(`Couldn't post that: ${asMessage(e)}\n`))
      }
    })
    const router = new LiveryRouter({
      reader,
      claims,
      queue,
      tokens,
      store: liveries,
      finished: finished.for("livery"),
      stalePin,
      ...liveryRouterSettings(livery),
    })

    const incidents =
      incidentSettings && incidentStore && recordings && acRoot
        ? new IncidentRouter({
            recordings,
            acRoot,
            ...(process.env["CHAMPCTL_AC_CONTENT"]
              ? { acContent: process.env["CHAMPCTL_AC_CONTENT"] }
              : {}),
            ...(process.env["CHAMPCTL_REPLAY_URL"]
              ? { replayUrl: process.env["CHAMPCTL_REPLAY_URL"] }
              : {}),
            current: () =>
              currentChampionship({
                reader,
                ...(livery.championshipId ? { pinned: livery.championshipId } : {}),
                finished: finished.for("livery"),
                untilNextStarts: true,
                stalePin,
              }),
            reader,
            claims,
            store: incidentStore,
            stewardRoleId: incidentSettings.stewardRoleId,
            ...(incidentSettings.vote
              ? {
                  vote: {
                    hours: incidentSettings.vote.hours ?? 48,
                    roleId: incidentSettings.vote.roleId,
                  },
                }
              : {}),
            timeZone: profile.schedule.timezone,
            log: (line) => process.stderr.write(`${new Date().toISOString()} ${line}\n`),
            channels: {
              create: (name, userIds, roleIds) =>
                transport.createPrivateChannel(guildId, {
                  parentId: incidentSettings.categoryId,
                  name,
                  roleIds,
                  userIds,
                }),
              post: (channelId, content, files, pings, pingRoles, buttons) =>
                transport.post({
                  channelId,
                  content,
                  source: "an incident's channel",
                  ...(files?.length ? { files } : {}),
                  ...(pings?.length ? { pings } : {}),
                  ...(pingRoles?.length ? { pingRoles } : {}),
                  ...(buttons?.length ? { buttons } : {}),
                }),
              open: (channelId, name, roleIds, userIds) =>
                transport.openChannel(channelId, name, roleIds, userIds),
              remove: (channelId) => transport.removeChannel(channelId),
              lock: (channelId, name) =>
                transport.lockChannel(channelId, name, incidentSettings.closedCategoryId),
              poll: (channelId, question, answers, hours) =>
                transport.postPoll(channelId, question, answers, hours),
              pollResults: (channelId, messageId) => transport.pollResults(channelId, messageId),
              endPoll: (channelId, messageId) => transport.endPoll(channelId, messageId),
            },
          })
        : undefined
    if (incidents) {
      void incidents.warm()
      process.stderr.write("Answering /incident.\n")
      // Every five minutes: a closed vote waits that long at most to be counted,
      // and a draft left a day that long to be withdrawn.
      const vote = Boolean(incidentSettings?.vote)
      const timer = setInterval(() => {
        void incidents.sweepDrafts()
        if (vote) void incidents.settlePolls()
      }, 5 * 60_000)
      stopPolls = async () => clearInterval(timer)
      void incidents.sweepDrafts()
      if (vote) {
        void incidents.settlePolls()
        process.stderr.write("Counting incident votes when they close.\n")
      }
    }

    const season =
      seasonSettings && seasonStore
        ? new SeasonRouter({
            store: seasonStore,
            adminRoleId: seasonSettings.adminRoleId,
            voterRoleId: seasonSettings.voterRoleId,
            content: () => installed.peek(),
            log: (line) => process.stderr.write(`${new Date().toISOString()} ${line}\n`),
            channel: {
              post: (content, pingRoles) =>
                transport.post({
                  channelId: seasonSettings.channelId,
                  content,
                  source: "discord.season.channelId in the profile",
                  ...(pingRoles?.length ? { pingRoles } : {}),
                }),
              postPoll: (content, question, answers, hours, oneVote, pingRoles) =>
                transport.postPoll(seasonSettings.channelId, question, answers, hours, {
                  multiselect: !oneVote,
                  content,
                  ...(pingRoles ? { pingRoles } : {}),
                }),
              pollResults: (messageId) =>
                transport.pollResults(seasonSettings.channelId, messageId),
              endPoll: (messageId) => transport.endPoll(seasonSettings.channelId, messageId),
            },
          })
        : undefined
    if (season) {
      // Every five minutes, like the incident votes: a phase moves on that long after it ends at most.
      const timer = setInterval(() => void season.advance(), 5 * 60_000)
      const stopIncidentPolls = stopPolls
      stopPolls = async () => {
        await stopIncidentPolls()
        clearInterval(timer)
        await season.idle()
      }
      void season.advance()
      process.stderr.write("Answering /season.\n")
    }

    let info: InfoRouter | undefined
    if (infoSettings && infoStore) {
      const uploadBaseUrl = livery.uploadBaseUrl
      const carsets = new Map<string, string>()
      const championshipInfo = new ChampionshipInfo({
        reader,
        profile,
        baseUrl,
        links: infoSettings.links ?? [],
        ...(uploadBaseUrl
          ? {
              // Once a championship has a link it keeps it, so it's found once
              // rather than written for on every refresh.
              carsetUrl: async (id: string, c: Championship) => {
                const known = carsets.get(id)
                if (known) return known
                await liveries.setCars(id, racedCars(c))
                if ((await liveries.carset(id)).length === 0) return undefined
                const url = await carsetUrl(liveries, id, uploadBaseUrl, new Date())
                carsets.set(id, url)
                return url
              },
            }
          : {}),
        store: infoStore,
        channel: {
          post: (embed) => transport.postEmbed(infoSettings.channelId, embed),
          edit: (id, embed) => transport.editEmbed(infoSettings.channelId, id, embed),
          remove: (id) => transport.deleteMessage(infoSettings.channelId, id),
          exists: (id) => transport.messageExists(infoSettings.channelId, id),
        },
        log: (line) => process.stderr.write(`${new Date().toISOString()} ${line}\n`),
      })
      stopInfo = championshipInfo.start(
        15 * 60_000,
        watchdog.watch("The info message", 15 * 60_000),
      )
      info = new InfoRouter({
        info: championshipInfo,
        adminRoleId: infoSettings.adminRoleId,
        guildId,
        channelId: infoSettings.channelId,
      })
      process.stderr.write("Keeping the championship info up to date.\n")
    }

    transport.listen(
      {
        handle: (c) =>
          c.name === "championship" && c.subcommand === "content" && infoSettings
            ? contentCommand(c, { cache: installed, adminRoleId: infoSettings.adminRoleId })
            : c.name === "championship" && info
              ? info.handle(c)
              : c.name === "incident" && incidents
                ? incidents.handle(c)
                : c.name === "season" && season
                  ? season.handle(c)
                  : router.handle(c),
        press: (p) =>
          incidents
            ? incidents.press(p)
            : Promise.resolve({ content: "I don't know that button." }),
        autocomplete: (c, focused) =>
          c.name === "incident" && incidents
            ? incidents.autocomplete(c, focused)
            : c.name === "season" && season
              ? season.autocomplete(c, focused)
              : Promise.resolve([]),
      },
      {
        ...(profile.discord.adminChannelId
          ? { adminChannelId: profile.discord.adminChannelId }
          : {}),
      },
    )
    process.stderr.write(
      `Answering /livery. Uploads go to ${storePath}; champctl-liveries --drain applies them.\n`,
    )

    if (voice) {
      const adminChannelId = profile.discord.adminChannelId
      stopQualiCall = new QualiCall({
        reader,
        finished: finished.for("quali-call"),
        ...(postedRounds ? { posted: postedRounds } : {}),
        profile,
        channels: voice,
        mover: { move: (from, to) => transport.moveVoiceMembers(guildId, from, to) },
        log: (line) => process.stderr.write(`${new Date().toISOString()} ${line}\n`),
        notify: async (content) => {
          if (adminChannelId) {
            await transport.post({
              channelId: adminChannelId,
              content,
              source: "discord.adminChannelId in the profile",
            })
          }
        },
      }).start(60_000, watchdog.watch("The quali call", 60_000))
      process.stderr.write(
        `Moving Pit Lane to Race Control when qualifying starts. ${skipping(finished.for("quali-call"))}\n`,
      )
    }

    if (racers && racersStore) {
      const adminChannelId = profile.discord.adminChannelId
      stopRacers = new RacersWatch({
        reader,
        finished: finished.for("racers"),
        links: claims,
        role: {
          holders: () => transport.roleHolders(guildId, racers.roleId),
          add: (userId) => transport.setRole(guildId, userId, racers.roleId, true),
          remove: async (userId) => {
            await transport.setRole(guildId, userId, racers.roleId, false)
          },
        },
        roleId: racers.roleId,
        marks: racersStore,
        graceDays: racers.graceDays ?? 7,
        baseUrl,
        post: (content, ping) =>
          transport.post({
            channelId: racers.channelId,
            content,
            source: "discord.racers.channelId in the profile",
            ...(ping.users?.length ? { pings: ping.users } : {}),
            ...(ping.roles?.length ? { pingRoles: ping.roles } : {}),
          }),
        notify: async (content) => {
          if (adminChannelId) {
            await transport.post({
              channelId: adminChannelId,
              content,
              source: "discord.adminChannelId in the profile",
            })
          }
        },
        log: (line) => process.stderr.write(`${new Date().toISOString()} ${line}\n`),
      }).start(15 * 60_000, watchdog.watch("The Racers watch", 15 * 60_000))
      process.stderr.write(`Looking after the Racers role. ${skipping(finished.for("racers"))}\n`)
    }

    const announceChannelId = profile.discord.announceChannelId
    if (profile.discord.postStandingsWhenRaced && announceChannelId) {
      const tellAdmins = async (content: string) => {
        const adminChannelId = profile.discord?.adminChannelId
        if (adminChannelId) {
          await transport.post({
            channelId: adminChannelId,
            content,
            source: "discord.adminChannelId in the profile",
          })
        }
      }
      const trophyChannelId = profile.discord.trophyChannelId
      const podiums: TrophyDeps | undefined = trophyChannelId
        ? {
            reader,
            timezone: profile.schedule.timezone,
            fetchAsset: (path) => fetchAsset(baseUrl, path),
            post: (message) =>
              transport.post({
                channelId: trophyChannelId,
                source: "discord.trophyChannelId in the profile",
                ...message,
              }),
            posted: (id) => trophies.posted(id),
            record: (id, cls) => trophies.record(id, cls, new Date()),
          }
        : undefined
      stopStandings = new StandingsWatch({
        reader,
        finished: finished.for("standings"),
        ...(postedRounds ? { posted: postedRounds } : {}),
        log: (line) => process.stderr.write(`${new Date().toISOString()} ${line}\n`),
        post: async (id, name, sent) => {
          const championship = await reader.exportChampionship(id)
          const resolved = await resolveStandings(reader, championship, id, args, baseUrl)
          if (!resolved) throw new Error("no standings to post")
          for (const content of standingsMessage(name, resolved)) {
            await transport.post({
              channelId: announceChannelId,
              content,
              source: "discord.announceChannelId in the profile",
            })
            sent()
          }
          // The standings are out; a podium that fails is for the admins, not a retry.
          const outcome = podiums
            ? await postPodiumIfRaced(podiums, championship, id, name).catch(
                (e: unknown): TrophyOutcome => ({
                  kind: "failed",
                  championshipId: id,
                  name,
                  error: asMessage(e),
                }),
              )
            : undefined
          if (outcome?.kind === "failed") {
            await tellAdmins(
              `${name} is over, but I couldn't post its podium: ${outcome.error}. ` +
                `\`champctl-bot trophy ${id}\` posts it.`,
            )
          }
          // Asked after every round still to come, so a skin fixed in time stops being mentioned.
          if (podiums && !outcome) {
            const warning = await skinsWithoutPreview((car) => reader.carPage(car), championship)
              .then((missing) => previewWarning(name, missing))
              .catch((e: unknown) => {
                process.stderr.write(`couldn't check ${name}'s skin previews: ${asMessage(e)}\n`)
                return []
              })
            for (const part of warning) await tellAdmins(part)
          }
          return resolved.warned
        },
        notify: tellAdmins,
      }).start(2 * 60_000, watchdog.watch("The standings watch", 2 * 60_000))
      process.stderr.write(
        `Posting the standings when each round has been raced. ${skipping(finished.for("standings"))}\n`,
      )
    }

    const botLog = profile.discord.botLogChannelId
    stopRecorderAlerts = new RecorderAlertPoster({
      alerts: recorderAlerts,
      ...(botLog
        ? {
            post: async (content: string) => {
              await transport.post({
                channelId: botLog,
                content,
                source: "discord.botLogChannelId in the profile",
              })
            },
          }
        : {}),
      log: (line) => process.stderr.write(`${new Date().toISOString()} ${line}\n`),
    }).start(60_000, watchdog.watch("The recorder alerts", 60_000))

    const why = await new Promise<string | undefined>((done) => {
      const stop = () => done(undefined)
      process.once("SIGINT", stop)
      process.once("SIGTERM", stop)
      setInterval(() => {
        const stale = watchdog.stale()
        if (stale) done(stale)
        else restarts.working(startedAt)
      }, 60_000).unref()
    })
    if (!why) return 0
    process.stderr.write(
      `${new Date().toISOString()} Giving up: ${why}. Exiting to be restarted.\n`,
    )
    restarts.gaveUp()
    process.exitCode = 1
    // A hung loop never lets the shutdown below finish.
    setTimeout(() => process.exit(1), 30_000).unref()
    return 1
  } finally {
    // Closed in reverse, and the databases last: SQLite leaves a -wal beside
    // the file, and a queue whose log was never checkpointed is one the drain
    // reads short.
    await stopQualiCall()
    await stopStandings()
    await stopPolls()
    await stopRacers()
    await stopInfo()
    await stopRecorderAlerts()
    await transport.close()
    liveries.close()
    incidentStore?.close()
    seasonStore?.close()
    racersStore?.close()
    infoStore?.close()
    restarts.close()
    recorderAlerts.close()
    contentCache?.close()
    trophies.close()
    finished.close()
    tokens.close()
    queue.close()
    claims.close()
  }
}

/** Posted rounds, kept in the finished table under a watcher name of their own. */
function posted(store: FinishedChampionships): PostedRounds {
  return { has: (key) => store.all().has(key), add: (key) => store.add(key) }
}

async function connect(options: { voice?: boolean } = {}): Promise<DiscordTransport> {
  const token = process.env[TOKEN_ENV]
  if (!token) {
    throw new UsageError(
      `No bot token. Put it in ${TOKEN_ENV}, or use --dry-run to see what would be posted.`,
    )
  }
  return GatewayTransport.login({ token, ...options })
}

/** Entry point used by both `bin/champctl-bot.js` and `npm run bot`. */
export async function run(argv: readonly string[]): Promise<void> {
  await runCli({ name: "champctl-bot", usage: USAGE, main }, argv)
}

// Run when executed directly, not when imported by a test.
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await run(process.argv.slice(2))
}
