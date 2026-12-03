import { MAX_LAPS, MAX_MINUTES, MAX_REVERSED, type RaceLength } from "../finalize/format.js"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { dirname, isAbsolute, resolve } from "node:path"

import { IANAZone } from "luxon"

import { DEFAULT_THRESHOLDS, type IncidentThresholds } from "../spectator/thresholds.js"
import type {
  Baseline,
  DiscordSettings,
  EntryListPolicy,
  FormatPreset,
  LiveryUploadSettings,
  QualiVoiceMove,
  ScheduleDefaults,
} from "./types.js"
import { type LeagueProfile, THEME_COLORS, type Weekday } from "./types.js"

const here = dirname(fileURLToPath(import.meta.url))
/** Repo root, from `src/profile/` or `dist/profile/`. */
const repoRoot = resolve(here, "..", "..")

export function builtInProfilePath(id: string): string {
  return resolve(repoRoot, "profiles", `${id}.json`)
}

/**
 * Loads a profile by id (`example`, from `profiles/`) or by path (`./my-league.json`).
 * Throws with a readable message rather than a JSON parse error.
 */
export async function loadProfile(idOrPath: string): Promise<LeagueProfile> {
  if (!idOrPath.trim())
    throw new Error(
      "No league profile: pass --profile <file> or set GRIDMOM_PROFILE. profiles/example.json is a place to start.",
    )
  const looksLikePath =
    idOrPath.includes("/") || idOrPath.includes("\\") || idOrPath.endsWith(".json")
  const path = looksLikePath
    ? isAbsolute(idOrPath)
      ? idOrPath
      : resolve(process.cwd(), idOrPath)
    : builtInProfilePath(idOrPath)

  let raw: string
  try {
    raw = await readFile(path, "utf8")
  } catch {
    throw new Error(`Could not read league profile at ${path}`)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (e) {
    throw new Error(`League profile at ${path} is not valid JSON: ${String(e)}`)
  }

  return validateProfile(parsed, path)
}

/** Every key `discord.announce` accepts. Rejecting the rest catches a typo. */
export const ANNOUNCE_PARTS: readonly string[] = ["track", "quali", "format", "signUp"]

/** Every setting an object takes, checked against its type, so a new field can't be left out. */
type Keys<T> = { readonly [K in keyof Required<T>]: true }
type Discord = Required<DiscordSettings>
type Incidents = Required<Discord["incidents"]>

/**
 * The settings each part of a profile takes, by where it sits. A key outside
 * them is refused: a misspelled `"discrod"` block would otherwise switch the
 * bot's settings off without a word. `theme`, `lapCount`, `incidentThresholds`,
 * `discord.announce` and `entryList.spectatorCars` name their own.
 */
const KNOWN: Record<string, Readonly<Record<string, true>>> = {
  "": {
    id: true,
    name: true,
    acsmBaseUrl: true,
    schedule: true,
    entryList: true,
    baseline: true,
    formats: true,
    newChampionshipTemplate: true,
    discord: true,
    lapCount: true,
    theme: true,
    excludedCarModels: true,
    incidentThresholds: true,
  } satisfies Keys<LeagueProfile>,
  schedule: {
    weekday: true,
    qualiStart: true,
    timezone: true,
    practiceMinutes: true,
    qualiMinutes: true,
  } satisfies Keys<ScheduleDefaults>,
  entryList: {
    targetSlots: true,
    reservedPitBoxes: true,
    raceNumberFromSkin: true,
    uniqueSkins: true,
    spectatorCars: true,
  } satisfies Keys<EntryListPolicy>,
  baseline: { raceSetup: true, championship: true } satisfies Keys<Baseline>,
  "formats[]": {
    name: true,
    length: true,
    reversedGridPositions: true,
    mandatoryPit: true,
    extraLap: true,
    note: true,
  } satisfies Keys<FormatPreset>,
  // Either kind's number, as each length takes one: the preset's own check
  // says which one goes with which kind.
  "formats[].length": { kind: true, laps: true, minutes: true } satisfies Record<
    keyof Extract<RaceLength, { kind: "laps" }> | keyof Extract<RaceLength, { kind: "minutes" }>,
    true
  >,
  discord: {
    adminChannelId: true,
    botLogChannelId: true,
    announceChannelId: true,
    trophyChannelId: true,
    announce: true,
    guildId: true,
    livery: true,
    qualiVoiceMove: true,
    postStandingsWhenRaced: true,
    incidents: true,
    season: true,
    racers: true,
    info: true,
  } satisfies Keys<DiscordSettings>,
  "discord.livery": {
    channelIds: true,
    roleIds: true,
    autoApply: true,
    uploadBaseUrl: true,
    championshipId: true,
  } satisfies Keys<LiveryUploadSettings>,
  "discord.qualiVoiceMove": {
    fromChannelId: true,
    toChannelId: true,
  } satisfies Keys<QualiVoiceMove>,
  "discord.incidents": {
    categoryId: true,
    stewardRoleId: true,
    closedCategoryId: true,
    vote: true,
  } satisfies Keys<Incidents>,
  "discord.incidents.vote": { roleId: true, hours: true } satisfies Keys<Incidents["vote"]>,
  "discord.season": { channelId: true, adminRoleId: true, voterRoleId: true } satisfies Keys<
    Discord["season"]
  >,
  "discord.racers": { roleId: true, channelId: true, graceDays: true } satisfies Keys<
    Discord["racers"]
  >,
  "discord.info": { channelId: true, adminRoleId: true, links: true } satisfies Keys<
    Discord["info"]
  >,
  "discord.info.links[]": { label: true, url: true } satisfies Keys<
    Required<Discord["info"]>["links"][number]
  >,
}

/** Every key the profile has that its part doesn't take, each with the nearest one it might mean. */
function unknownKeys(profile: Record<string, unknown>): string[] {
  const found: string[] = []
  for (const [where, known] of Object.entries(KNOWN)) {
    for (const [path, value] of at(profile, where)) {
      // A list where a block belongs reads as a block with nothing set, which
      // turns its settings off as quietly as a misspelled name does.
      if (Array.isArray(value) && path) found.push(`\`${path}\` must be an object, not a list`)
      if (typeof value !== "object" || value === null || Array.isArray(value)) continue
      for (const key of Object.keys(value)) {
        if (Object.hasOwn(known, key)) continue
        const named = path ? `${path}.${key}` : key
        found.push(`\`${named}\` isn't a setting GridMom knows${suggest(key, Object.keys(known))}`)
      }
    }
  }
  return found
}

/** The values at a dotted path, a `[]` step taking each element, with each one's own path. */
function at(root: unknown, where: string): [string, unknown][] {
  let here: [string, unknown][] = [["", root]]
  for (const step of where ? where.split(".") : []) {
    const each = step.endsWith("[]")
    const key = each ? step.slice(0, -2) : step
    here = here.flatMap(([path, v]) => {
      if (typeof v !== "object" || v === null) return []
      const next = (v as Record<string, unknown>)[key]
      const named = path ? `${path}.${key}` : key
      if (!each) return [[named, next] as [string, unknown]]
      return Array.isArray(next)
        ? next.map((e, i) => [`${named}[${i}]`, e] as [string, unknown])
        : []
    })
  }
  return here
}

/** "; did you mean `x`?" for the known key a typo most likely meant, or nothing. */
function suggest(key: string, known: readonly string[]): string {
  const near = nearest(key, known)
  return near ? `; did you mean \`${near}\`?` : ""
}

/** The known key a typo most likely meant: the same but for case, or two edits away at most. */
function nearest(key: string, known: readonly string[]): string | undefined {
  const lower = key.toLowerCase()
  const same = known.find((k) => k.toLowerCase() === lower)
  if (same) return same
  let best: { k: string; d: number } | undefined
  for (const k of known) {
    const d = distance(lower, k.toLowerCase())
    if (d <= 2 && (!best || d < best.d)) best = { k, d }
  }
  return best?.k
}

/** Edits, one character at a time, from one word to the other. */
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const next = [i]
    for (let j = 1; j <= b.length; j++)
      next[j] = Math.min(
        row[j]! + 1,
        next[j - 1]! + 1,
        row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      )
    row = next
  }
  return row[b.length]!
}

/** A thrown problem in one part of a profile, caught by its section. */
class Problem {
  constructor(readonly message: string) {}
}

/** A profile that can't be used, with every problem found, one per part of it. */
export class ProfileError extends Error {
  constructor(
    readonly source: string,
    readonly problems: readonly string[],
  ) {
    super(
      problems.length === 1
        ? `League profile ${source} is invalid: ${problems[0]}`
        : `League profile ${source} is invalid in ${problems.length} ways:\n${problems.map((m) => `  - ${m}`).join("\n")}`,
    )
  }
}

/** Structural validation. Enough to fail loudly on a typo, not a full schema. */
export function validateProfile(v: unknown, source = "<inline>"): LeagueProfile {
  if (typeof v !== "object" || v === null || Array.isArray(v))
    throw new ProfileError(source, ["expected an object"])
  const p = v as Record<string, unknown>
  // Each part of the profile is checked on its own, to its first problem, so
  // one run names every part that's wrong rather than the first of them.
  const problems: string[] = []
  const bad = (msg: string): never => {
    throw new Problem(msg)
  }
  const section = (check: () => void) => {
    try {
      check()
    } catch (e) {
      if (!(e instanceof Problem)) throw e
      problems.push(e.message)
    }
  }

  section(() => {
    if (typeof p["id"] !== "string" || !p["id"]) bad("missing `id`")
    if (typeof p["name"] !== "string" || !p["name"]) bad("missing `name`")
    const template = p["newChampionshipTemplate"]
    if (template !== undefined && (typeof template !== "string" || !/^\S+$/.test(template))) {
      bad("`newChampionshipTemplate` must be a championship id")
    }
  })

  section(() => {
    const s = p["schedule"]
    if (typeof s !== "object" || s === null) bad("missing `schedule`")
    const sched = s as Record<string, unknown>
    const weekday = sched["weekday"]
    if (typeof weekday !== "number" || weekday < 1 || weekday > 7) {
      bad("`schedule.weekday` must be 1..7 (Monday..Sunday)")
    }
    const qualiStart = sched["qualiStart"]
    if (typeof qualiStart !== "string" || !/^\d{2}:\d{2}$/.test(qualiStart)) {
      bad("`schedule.qualiStart` must be `HH:mm`")
    } else if (!isClock(qualiStart)) {
      bad(`\`schedule.qualiStart\` must be a real time; ${JSON.stringify(qualiStart)} is not`)
    }

    // Checked against tzdata, not merely for being a non-empty string.
    //
    // Luxon does not throw on an unknown zone: `setZone` returns an *invalid*
    // DateTime, and every method on one answers politely. `toFormat` gives the
    // string "Invalid DateTime", `.weekday` gives NaN, `toISODate()` gives null.
    // So a transposed letter — "Amercia/Los_Angeles" — produced Discord messages
    // reading "round 1 is on Invalid DateTime", a NaN weekday comparison that
    // silently never matched, and a null used as a Map key. None of it looked
    // like a configuration mistake, which is the reason to catch it here.
    const timezone = sched["timezone"]
    if (typeof timezone !== "string" || !timezone) {
      bad("`schedule.timezone` must be an IANA zone name")
    } else if (!IANAZone.isValidZone(timezone)) {
      bad(
        `\`schedule.timezone\` ${JSON.stringify(timezone)} is not a timezone this system knows. ` +
          `It wants an IANA name such as "America/Los_Angeles" or "Europe/London".`,
      )
    }
    for (const k of ["practiceMinutes", "qualiMinutes"] as const) {
      if (typeof sched[k] !== "number" || sched[k] < 0) bad(`\`schedule.${k}\` must be >= 0`)
    }
  })

  section(() => {
    const el = p["entryList"]
    if (typeof el !== "object" || el === null) bad("missing `entryList`")
    const entry = el as Record<string, unknown>
    if (typeof entry["targetSlots"] !== "number" || entry["targetSlots"] < 0) {
      bad("`entryList.targetSlots` must be >= 0")
    }
    const spectators = entry["spectatorCars"]
    if (spectators !== undefined) {
      if (!Array.isArray(spectators)) bad("`entryList.spectatorCars` must be a list")
      const seen = new Set<unknown>()
      ;(spectators as unknown[]).forEach((car, i) => {
        const at = `\`entryList.spectatorCars[${i}]`
        if (typeof car !== "object" || car === null) bad(`${at}\` must be an object`)
        const c = car as Record<string, unknown>
        for (const key of Object.keys(c)) {
          const known = ["name", "model", "guid", "skin"]
          if (!known.includes(key))
            bad(`${at}.${key}\` isn't a setting GridMom knows${suggest(key, known)}`)
        }
        for (const key of ["name", "model"] as const) {
          // Compared exactly against ACSM's, so a stray space would warn forever.
          if (typeof c[key] !== "string" || !c[key] || c[key] !== c[key].trim()) {
            bad(`${at}.${key}\` must be set, with no spaces around it`)
          }
        }
        if (c["skin"] !== undefined && typeof c["skin"] !== "string")
          bad(`${at}.skin\` must be text`)
        if (typeof c["guid"] !== "string" || !/^\d{17}$/.test(c["guid"])) {
          bad(`${at}.guid\` must be a Steam id, 17 digits`)
        }
        if (seen.has(c["guid"])) bad(`${at}.guid\` is already another spectator car's`)
        seen.add(c["guid"])
      })
    }
  })

  section(() => {
    if (
      p["baseline"] !== undefined &&
      (typeof p["baseline"] !== "object" || p["baseline"] === null)
    ) {
      bad("`baseline` must be an object")
    }
    // ACSM's own fields, taken as given, but in a block: a list here reads as
    // nothing set, and the baseline would compare against none of it.
    for (const key of ["raceSetup", "championship"] as const) {
      const block = (p["baseline"] as Record<string, unknown> | undefined)?.[key]
      if (
        block !== undefined &&
        (typeof block !== "object" || block === null || Array.isArray(block))
      )
        bad(`\`baseline.${key}\` must be an object of Server Manager's settings`)
    }
  })

  section(() => {
    const thresholds = p["incidentThresholds"]
    if (thresholds !== undefined) {
      if (typeof thresholds !== "object" || thresholds === null || Array.isArray(thresholds))
        bad("`incidentThresholds` must be an object")
      for (const [key, value] of Object.entries(thresholds as Record<string, unknown>)) {
        const known = ["overlapM", "moveM", "holdM", "lookbackS"]
        if (!known.includes(key)) {
          bad(`\`incidentThresholds.${key}\` isn't a threshold GridMom knows${suggest(key, known)}`)
        }
        if (typeof value !== "number" || !(value > 0))
          bad(`\`incidentThresholds.${key}\` must be a positive number`)
      }
      // A car that moved less than holdM held its line and one that moved
      // moveM or more moved; crossed, a car could count as doing both.
      const merged = { ...DEFAULT_THRESHOLDS, ...(thresholds as Partial<IncidentThresholds>) }
      if (merged.holdM >= merged.moveM) {
        bad(
          `\`incidentThresholds.holdM\` (${merged.holdM}) must be less than \`moveM\` (${merged.moveM})`,
        )
      }
    }
  })

  section(() => {
    // Checked rather than trusted, because a preset is a button someone taps
    // under time pressure and then pushes. A malformed length here would arrive
    // in the UI as a race with no end condition — `Race.Laps: 0` and
    // `Race.Time: 0` together — which nothing downstream rejects.
    const formats = p["formats"]
    if (formats !== undefined) {
      if (!Array.isArray(formats)) bad("`formats` must be an array")
      ;(formats as unknown[]).forEach((f, i) => {
        const problem = presetProblem(f, `\`formats[${i}]\``)
        if (problem) bad(problem)
      })
    }
  })

  section(() => {
    const lapCount = p["lapCount"]
    if (lapCount !== undefined) {
      if (typeof lapCount !== "object" || lapCount === null || Array.isArray(lapCount)) {
        bad("`lapCount` must be an object")
      }
      const lc = lapCount as Record<string, unknown>
      for (const key of Object.keys(lc)) {
        const known = ["raceMinutes", "proposeAt", "approverRoleId"]
        if (!known.includes(key)) {
          bad(`\`lapCount.${key}\` isn't a setting GridMom knows${suggest(key, known)}`)
        }
      }
      const minutes = lc["raceMinutes"]
      if (
        typeof minutes !== "number" ||
        !Number.isInteger(minutes) ||
        minutes < 1 ||
        minutes > MAX_MINUTES
      ) {
        bad(`\`lapCount.raceMinutes\` must be a whole number between 1 and ${MAX_MINUTES}`)
      }
      const at = lc["proposeAt"]
      if (at !== undefined && !isClock(at)) bad("`lapCount.proposeAt` must be a time, as `HH:mm`")
      const role = lc["approverRoleId"]
      if (role !== undefined && (typeof role !== "string" || !/^\d{17,20}$/.test(role))) {
        bad("`lapCount.approverRoleId` must be a Discord role id, 17 to 20 digits")
      }
    }
  })

  section(() => {
    // Hex only, so a typo is refused at startup: in the browser, a color CSS
    // can't parse is dropped without a word and the default shows instead.
    const theme = p["theme"]
    if (theme !== undefined) {
      if (typeof theme !== "object" || theme === null || Array.isArray(theme)) {
        bad("`theme` must be an object")
      }
      for (const [key, value] of Object.entries(theme as Record<string, unknown>)) {
        if (!(THEME_COLORS as readonly string[]).includes(key)) {
          bad(
            `\`theme.${key}\` isn't a color GridMom knows${suggest(key, THEME_COLORS)}. Known: ${THEME_COLORS.join(", ")}`,
          )
        }
        if (typeof value !== "string" || !/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(value)) {
          bad(`\`theme.${key}\` must be a hex color, like "#4c8dff"`)
        }
      }
    }
  })

  section(() => {
    // A snowflake: 17 to 20 decimal digits, which is what Discord's "Copy ID"
    // puts on the clipboard. Checked here because the two things people paste
    // instead — a channel *name* and a channel *link* — both reach Discord as an
    // id it cannot find, and the post fails. On a nightly cron that is a report
    // nobody reads for a week, reported as a channel nobody typed wrong.
    const discord = p["discord"]
    if (discord !== undefined) {
      if (typeof discord !== "object" || discord === null) bad("`discord` must be an object")
      const d = discord as Record<string, unknown>
      for (const key of [
        "adminChannelId",
        "announceChannelId",
        "trophyChannelId",
        "botLogChannelId",
      ] as const) {
        const channel = d[key]
        if (
          channel !== undefined &&
          (typeof channel !== "string" || !/^\d{17,20}$/.test(channel))
        ) {
          bad(
            `\`discord.${key}\` must be a Discord channel id — 17 to 20 digits, the way ` +
              '"Copy Channel ID" gives it, not a channel name and not a link',
          )
        }
      }
      const announce = d["announce"]
      if (announce !== undefined) {
        if (typeof announce !== "object" || announce === null || Array.isArray(announce)) {
          bad("`discord.announce` must be an object")
        }
        // Named rather than accepted wholesale: a typo in an opt-*out* block is
        // silent in the worst direction. `"quail": false` leaves quali on and
        // reads, to whoever wrote it, as a part they have already turned off.
        for (const [k, v] of Object.entries(announce as Record<string, unknown>)) {
          if (!ANNOUNCE_PARTS.includes(k)) {
            bad(
              `\`discord.announce.${k}\` is not a thing${suggest(k, ANNOUNCE_PARTS)}. Known parts: ${ANNOUNCE_PARTS.join(", ")}`,
            )
          }
          if (typeof v !== "boolean") bad(`\`discord.announce.${k}\` must be true or false`)
        }
      }

      const guildId = (discord as Record<string, unknown>)["guildId"]
      if (guildId !== undefined && (typeof guildId !== "string" || !/^\d{17,20}$/.test(guildId))) {
        bad(
          "`discord.guildId` must be a Discord server id — 17 to 20 digits, from right-clicking " +
            "the server with Developer Mode on",
        )
      }

      const voice = d["qualiVoiceMove"]
      if (voice !== undefined) {
        const v = voice as Record<string, unknown> | null
        for (const key of ["fromChannelId", "toChannelId"] as const) {
          if (typeof v?.[key] !== "string" || !/^\d{17,20}$/.test(v[key] as string)) {
            bad(
              `\`discord.qualiVoiceMove.${key}\` must be a voice channel id — 17 to 20 digits, ` +
                'the way "Copy Channel ID" gives it',
            )
          }
        }
      }

      const whenRaced = d["postStandingsWhenRaced"]
      if (whenRaced !== undefined && typeof whenRaced !== "boolean") {
        bad("`discord.postStandingsWhenRaced` must be true or false")
      }

      const incidents = d["incidents"]
      if (incidents !== undefined) {
        const i = incidents as Record<string, unknown> | null
        for (const key of ["categoryId", "stewardRoleId", "closedCategoryId"] as const) {
          if (key === "closedCategoryId" && i?.[key] === undefined) continue
          if (typeof i?.[key] !== "string" || !/^\d{17,20}$/.test(i[key] as string)) {
            bad(
              `\`discord.incidents.${key}\` must be an id — 17 to 20 digits, the way "Copy ` +
                `${key === "stewardRoleId" ? "Role" : "Channel"} ID" gives it`,
            )
          }
        }
        const vote = i?.["vote"] as Record<string, unknown> | null | undefined
        if (vote !== undefined) {
          if (typeof vote?.["roleId"] !== "string" || !/^\d{17,20}$/.test(vote["roleId"])) {
            bad(
              '`discord.incidents.vote.roleId` must be an id — 17 to 20 digits, the way "Copy Role ID" gives it',
            )
          }
          const hours = vote?.["hours"]
          // Discord's own limits on a poll: an hour to 32 days.
          if (
            hours !== undefined &&
            !(Number.isInteger(hours) && (hours as number) >= 1 && (hours as number) <= 768)
          ) {
            bad("`discord.incidents.vote.hours` must be a whole number of hours from 1 to 768")
          }
        }
      }

      const season = d["season"]
      if (season !== undefined) {
        const s = season as Record<string, unknown> | null
        for (const key of ["channelId", "adminRoleId", "voterRoleId"] as const) {
          if (typeof s?.[key] !== "string" || !/^\d{17,20}$/.test(s[key] as string)) {
            bad(
              `\`discord.season.${key}\` must be an id — 17 to 20 digits, the way "Copy ` +
                `${key === "channelId" ? "Channel" : "Role"} ID" gives it`,
            )
          }
        }
      }

      const racers = d["racers"]
      if (racers !== undefined) {
        const r = racers as Record<string, unknown> | null
        for (const key of ["roleId", "channelId"] as const) {
          if (typeof r?.[key] !== "string" || !/^\d{17,20}$/.test(r[key] as string)) {
            bad(
              `\`discord.racers.${key}\` must be an id — 17 to 20 digits, the way "Copy ` +
                `${key === "channelId" ? "Channel" : "Role"} ID" gives it`,
            )
          }
        }
        // It tells the admins a day before it takes the role, and that is the
        // only warning anyone gets.
        if (d["adminChannelId"] === undefined) {
          bad("`discord.racers` needs `discord.adminChannelId`, where it says whose role it takes")
        }
        const days = r?.["graceDays"]
        if (days !== undefined && !(Number.isInteger(days) && (days as number) >= 0)) {
          bad("`discord.racers.graceDays` must be a whole number of days")
        }
      }

      const info = d["info"]
      if (info !== undefined) {
        const i = info as Record<string, unknown> | null
        for (const key of ["channelId", "adminRoleId"] as const) {
          if (typeof i?.[key] !== "string" || !/^\d{17,20}$/.test(i[key] as string)) {
            bad(
              `\`discord.info.${key}\` must be an id — 17 to 20 digits, the way "Copy ` +
                `${key === "channelId" ? "Channel" : "Role"} ID" gives it`,
            )
          }
        }
        const links = i?.["links"]
        if (
          links !== undefined &&
          !(
            Array.isArray(links) &&
            links.every(
              (l) =>
                typeof l?.label === "string" &&
                l.label.trim() !== "" &&
                typeof l?.url === "string" &&
                /^https?:\/\/\S+$/.test(l.url),
            )
          )
        ) {
          bad(
            "`discord.info.links` must be a list of { label, url }, each url starting http:// or https://",
          )
        }
      }

      // Same check, same reason: a channel *name* and a role *mention* both reach
      // Discord as an id it cannot find. Here the failure is worse than a missing
      // report — a clamp built from ids that match nothing refuses every driver,
      // and reads as a bot that is down.
      const livery = (discord as Record<string, unknown>)["livery"]
      if (livery !== undefined) {
        if (typeof livery !== "object" || livery === null) bad("`discord.livery` must be an object")
        const l = livery as Record<string, unknown>
        for (const key of ["channelIds", "roleIds"] as const) {
          const value = l[key]
          if (value === undefined) continue
          if (
            !Array.isArray(value) ||
            value.some((v) => typeof v !== "string" || !/^\d{17,20}$/.test(v))
          ) {
            bad(
              `\`discord.livery.${key}\` must be an array of Discord ids — 17 to 20 digits each, ` +
                `the way "Copy ID" gives them, not names and not mentions`,
            )
          }
        }
        if (l["autoApply"] !== undefined && typeof l["autoApply"] !== "boolean") {
          bad("`discord.livery.autoApply` must be true or false")
        }

        if (l["championshipId"] !== undefined && typeof l["championshipId"] !== "string") {
          bad("`discord.livery.championshipId` must be a championship id")
        }

        // Checked here as well as at mint time. Finding out from a failed profile
        // load is a great deal better than finding out because a driver's upload
        // link never worked, and better still than not finding out because it did.
        const base = l["uploadBaseUrl"]
        if (base !== undefined) {
          if (typeof base !== "string") bad("`discord.livery.uploadBaseUrl` must be a URL")
          let parsed: URL
          try {
            parsed = new URL(base as string)
          } catch {
            bad(`\`discord.livery.uploadBaseUrl\` isn't a URL: ${JSON.stringify(base)}`)
            throw new Error("unreachable")
          }
          // Written as "https, or http on loopback" rather than "not https unless
          // loopback". The second spelling exempted the *scheme check itself* on
          // localhost, so `ftp://localhost/up` and `file://localhost/` validated
          // and then handed a driver a link that could never work.
          const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)
          const ok = parsed.protocol === "https:" || (parsed.protocol === "http:" && loopback)
          if (!ok) {
            bad(
              "`discord.livery.uploadBaseUrl` must be https — the upload token travels in the URL, " +
                "so http would put it in every proxy log on the way. http is allowed on localhost.",
            )
          }
        }
      }
    }
  })

  section(() => {
    const url = p["acsmBaseUrl"]
    if (url === undefined) return
    let parsed: URL | undefined
    try {
      parsed = typeof url === "string" ? new URL(url) : undefined
    } catch {}
    if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:"))
      bad('`acsmBaseUrl` must be Server Manager\'s address, like "https://acsm.example.com"')
  })

  section(() => {
    const models = p["excludedCarModels"]
    if (
      models !== undefined &&
      (!Array.isArray(models) || models.some((m) => typeof m !== "string"))
    )
      bad("`excludedCarModels` must be a list of car folder names")
  })

  problems.push(...unknownKeys(p))
  if (problems.length) throw new ProfileError(source, problems)

  const profile = v as LeagueProfile
  // Narrow the weekday now that it is range-checked.
  profile.schedule.weekday = profile.schedule.weekday as Weekday
  profile.baseline ??= {}
  return profile
}

/**
 * `HH:mm` that is a time of day. The shape alone accepts "99:99", which then
 * reaches Luxon's `set({ hour: 99 })` and yields an invalid DateTime rather
 * than an error anyone can act on.
 */
function isClock(v: unknown): boolean {
  if (typeof v !== "string" || !/^\d{2}:\d{2}$/.test(v)) return false
  const [h, m] = v.split(":").map(Number) as [number, number]
  return h <= 23 && m <= 59
}

/**
 * What's wrong with one entry in `formats`, or undefined if nothing is.
 *
 * Returns rather than throws so the checks read as a list and the caller stays
 * the only thing that decides what a bad profile does.
 */
function presetProblem(f: unknown, at: string): string | undefined {
  if (typeof f !== "object" || f === null) return `${at} must be an object`
  const preset = f as Record<string, unknown>

  if (typeof preset["name"] !== "string" || !preset["name"]) return `${at} needs a \`name\``

  const length = preset["length"]
  if (typeof length !== "object" || length === null) {
    return `${at}.length must be {"kind":"laps","laps":n} or {"kind":"minutes","minutes":n}`
  }
  const l = length as Record<string, unknown>
  const kind = l["kind"]
  if (kind !== "laps" && kind !== "minutes") {
    return `${at}.length.kind must be "laps" or "minutes", not ${JSON.stringify(kind)}`
  }
  // 1 rather than 0: a preset that sets a zero-length race is a button whose
  // whole effect is to remove the race's end condition.
  // Upper bounds as well as lower, and the same ones the plan endpoint
  // enforces. Without them a profile could carry `laps: 1e30`, pass startup
  // validation, and render a preset button whose only possible outcome was a
  // 400 — configuration that fails when someone clicks it rather than when it
  // is read. See MAX_LAPS in finalize/format.ts.
  const max = kind === "laps" ? MAX_LAPS : MAX_MINUTES
  const n = l[kind]
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > max) {
    return `${at}.length.${kind} must be a whole number between 1 and ${max}`
  }

  const reversed = preset["reversedGridPositions"]
  if (
    typeof reversed !== "number" ||
    !Number.isInteger(reversed) ||
    reversed < 0 ||
    reversed > MAX_REVERSED
  ) {
    return `${at}.reversedGridPositions must be a whole number between 0 and ${MAX_REVERSED}`
  }
  for (const k of ["mandatoryPit", "extraLap"] as const) {
    if (typeof preset[k] !== "boolean") return `${at}.${k} must be true or false`
  }
  return undefined
}
