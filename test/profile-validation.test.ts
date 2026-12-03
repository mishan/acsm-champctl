import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"

import { ProfileError, validateProfile } from "../src/profile/load.js"

const ID = "100000000000000001"

/** A league that sets every setting a profile takes, each to something valid. */
const full = () => ({
  id: "full",
  name: "Full League",
  acsmBaseUrl: "https://acsm.example.com",
  schedule: {
    weekday: 4,
    qualiStart: "19:30",
    timezone: "Europe/London",
    practiceMinutes: 45,
    qualiMinutes: 15,
  },
  entryList: {
    targetSlots: 24,
    reservedPitBoxes: [1],
    raceNumberFromSkin: "^(\\d+)_",
    uniqueSkins: true,
    spectatorCars: [{ name: "Stream", model: "ford_transit", guid: "90000000000000001" }],
  },
  baseline: { raceSetup: { RaceExtraLap: 0 }, championship: { EntryListType: 1 } },
  formats: [
    {
      name: "Sprint",
      length: { kind: "minutes", minutes: 25 },
      reversedGridPositions: 0,
      mandatoryPit: false,
      extraLap: false,
      note: "short",
    },
  ],
  newChampionshipTemplate: "abc-123",
  discord: {
    adminChannelId: ID,
    botLogChannelId: ID,
    announceChannelId: ID,
    trophyChannelId: ID,
    announce: { quali: true },
    guildId: ID,
    livery: {
      channelIds: [ID],
      roleIds: [ID],
      autoApply: false,
      uploadBaseUrl: "https://upload.example.com",
      championshipId: "abc-123",
    },
    qualiVoiceMove: { fromChannelId: ID, toChannelId: ID },
    postStandingsWhenRaced: true,
    incidents: {
      categoryId: ID,
      stewardRoleId: ID,
      closedCategoryId: ID,
      vote: { roleId: ID, hours: 48 },
    },
    season: { channelId: ID, adminRoleId: ID, voterRoleId: ID },
    racers: { roleId: ID, channelId: ID, graceDays: 7 },
    info: { channelId: ID, adminRoleId: ID, links: [{ label: "Rules", url: "https://x.example" }] },
  },
  lapCount: { raceMinutes: 30, proposeAt: "07:30", approverRoleId: ID },
  theme: { accent: "#f7a8c8" },
  excludedCarModels: ["ford_transit"],
  incidentThresholds: { overlapM: 2 },
})

/** Sets `value` at a dotted path, `[n]` for a list's element, on a copy of `profile`. */
function withAt(profile: Record<string, unknown>, path: string, value: unknown) {
  const copy = structuredClone(profile)
  const steps = path.replace(/\[(\d+)\]/g, ".$1").split(".")
  let here = copy as Record<string, unknown>
  for (const step of steps.slice(0, -1)) here = here[step] as Record<string, unknown>
  here[steps.at(-1)!] = value
  return copy
}

const problemsOf = (profile: unknown): readonly string[] => {
  try {
    validateProfile(profile)
  } catch (e) {
    if (e instanceof ProfileError) return e.problems
    throw e
  }
  return []
}

describe("a league profile", () => {
  const smallest = () => ({
    id: "small",
    name: "Small League",
    schedule: {
      weekday: 1,
      qualiStart: "20:00",
      timezone: "UTC",
      practiceMinutes: 30,
      qualiMinutes: 10,
    },
    entryList: { targetSlots: 12 },
  })

  it("needs nothing but a name, its schedule and its entry list", () => {
    expect(problemsOf(smallest())).toEqual([])
  })

  it.each([
    "id",
    "name",
    "schedule",
    "entryList",
    "schedule.weekday",
    "schedule.qualiStart",
    "schedule.timezone",
    "schedule.practiceMinutes",
    "schedule.qualiMinutes",
    "entryList.targetSlots",
  ])("names %s when it's missing", (field) => {
    const steps = field.split(".")
    const profile = structuredClone(smallest()) as Record<string, unknown>
    const parent = steps.length === 1 ? profile : (profile[steps[0]!] as Record<string, unknown>)
    delete parent[steps.at(-1)!]
    const problems = problemsOf(profile)
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain(`\`${field}\``)
  })

  it("takes every setting there is", () => {
    expect(problemsOf(full())).toEqual([])
  })

  it("ships an example that is a valid profile", () => {
    const example = JSON.parse(readFileSync("profiles/example.json", "utf8"))
    expect(problemsOf(example)).toEqual([])
  })

  it.each([
    ["discrod", "`discrod` isn't a setting GridMom knows; did you mean `discord`?"],
    [
      "schedule.weekdays",
      "`schedule.weekdays` isn't a setting GridMom knows; did you mean `weekday`?",
    ],
    [
      "entryList.TargetSlots",
      "`entryList.TargetSlots` isn't a setting GridMom knows; did you mean `targetSlots`?",
    ],
    ["baseline.race", "`baseline.race` isn't a setting GridMom knows"],
    [
      "formats[0].mandatoryPits",
      "`formats[0].mandatoryPits` isn't a setting GridMom knows; did you mean `mandatoryPit`?",
    ],
    [
      "discord.adminChannel",
      "`discord.adminChannel` isn't a setting GridMom knows; did you mean `adminChannelId`?",
    ],
    [
      "discord.livery.channelID",
      "`discord.livery.channelID` isn't a setting GridMom knows; did you mean `channelIds`?",
    ],
    ["discord.qualiVoiceMove.from", "`discord.qualiVoiceMove.from` isn't a setting GridMom knows"],
    [
      "discord.incidents.stewardsRoleId",
      "`discord.incidents.stewardsRoleId` isn't a setting GridMom knows; did you mean `stewardRoleId`?",
    ],
    [
      "discord.incidents.vote.hour",
      "`discord.incidents.vote.hour` isn't a setting GridMom knows; did you mean `hours`?",
    ],
    [
      "discord.season.voterRole",
      "`discord.season.voterRole` isn't a setting GridMom knows; did you mean `voterRoleId`?",
    ],
    [
      "discord.racers.graceDay",
      "`discord.racers.graceDay` isn't a setting GridMom knows; did you mean `graceDays`?",
    ],
    [
      "discord.info.channel",
      "`discord.info.channel` isn't a setting GridMom knows; did you mean `channelId`?",
    ],
    ["discord.info.links[0].href", "`discord.info.links[0].href` isn't a setting GridMom knows"],
  ])("refuses a setting it doesn't take: %s", (path, said) => {
    expect(problemsOf(withAt(full(), path, 1))).toEqual([said])
  })

  it("names every part that's wrong at once, each part's own problem", () => {
    const broken = {
      ...full(),
      name: "",
      schedule: { ...full().schedule, qualiStart: "25:00" },
      entryList: { targetSlots: -1 },
      formats: [{ name: "x" }],
      theme: { accent: "pink" },
      acsmBaseUrl: "acsm.example.com",
      discrod: {},
    }
    const problems = problemsOf(broken)
    expect(problems).toHaveLength(7)
    for (const field of [
      "name",
      "schedule.qualiStart",
      "entryList.targetSlots",
      "formats[0]",
      "theme.accent",
      "acsmBaseUrl",
      "discrod",
    ])
      expect(problems.some((p) => p.includes(`\`${field}`))).toBe(true)
    expect(() => validateProfile(broken, "my-league.json")).toThrow(
      /^League profile my-league\.json is invalid in 7 ways:\n {2}- /,
    )
  })

  it("says one problem on one line", () => {
    expect(() => validateProfile({ ...full(), name: "" }, "my-league.json")).toThrow(
      /^League profile my-league\.json is invalid: missing `name`$/,
    )
  })

  it.each([
    ["acsm.example.com", false],
    ["ftp://acsm.example.com", false],
    [42, false],
    ["http://localhost:8772", true],
    ["https://acsm.example.com", true],
  ])("takes %j as Server Manager's address: %s", (acsmBaseUrl, ok) => {
    expect(problemsOf({ ...full(), acsmBaseUrl })).toEqual(
      ok
        ? []
        : ['`acsmBaseUrl` must be Server Manager\'s address, like "https://acsm.example.com"'],
    )
  })

  it.each([[["ford_transit", 3]], ["ford_transit"]])(
    "refuses %j as the excluded cars",
    (excludedCarModels) => {
      expect(problemsOf({ ...full(), excludedCarModels })).toEqual([
        "`excludedCarModels` must be a list of car folder names",
      ])
    },
  )

  it.each([
    "schedule",
    "entryList",
    "baseline",
    "discord",
    "discord.livery",
    "discord.qualiVoiceMove",
    "discord.incidents",
    "discord.incidents.vote",
    "discord.season",
    "discord.racers",
    "discord.info",
    "discord.announce",
    "incidentThresholds",
    "theme",
    "lapCount",
  ])("refuses a list where %s's block belongs, which would read as nothing set", (path) => {
    const problems = problemsOf(withAt(full(), path, [{}]))
    expect(problems.some((p) => p.includes(`\`${path}\``) && p.includes("must be an object"))).toBe(
      true,
    )
  })

  const parts = Object.keys(full())
  it.each(
    parts.flatMap((part) =>
      [null, [], [null], "s", 1, true, {}, { x: 1 }].map((value) => [part, value] as const),
    ),
  )("says what's wrong with %s as %j, and never fails any other way", (part, value) => {
    // problemsOf throws anything that isn't a ProfileError, failing the test.
    expect(() => problemsOf(withAt(full(), part, value))).not.toThrow()
  })

  it.each([
    [
      "lapCount.RaceMinutes",
      "`lapCount.RaceMinutes` isn't a setting GridMom knows; did you mean `raceMinutes`?",
    ],
    [
      "incidentThresholds.overlapm",
      "`incidentThresholds.overlapm` isn't a threshold GridMom knows; did you mean `overlapM`?",
    ],
    ["theme.acent", "`theme.acent` isn't a color GridMom knows; did you mean `accent`?"],
    ["discord.announce.quail", "`discord.announce.quail` is not a thing; did you mean `quali`?"],
    [
      "entryList.spectatorCars[0].Guid",
      "`entryList.spectatorCars[0].Guid` isn't a setting GridMom knows; did you mean `guid`?",
    ],
  ])("suggests the setting a typo in %s meant, in a block that names its own", (path, said) => {
    const problems = problemsOf(withAt(full(), path, path.startsWith("theme") ? "#fff" : 1))
    expect(problems).toEqual([expect.stringContaining(said)])
  })

  it.each([
    ["baseline.raceSetup", []],
    ["baseline.championship", "x"],
  ])("refuses %s as %j, though it takes Server Manager's settings as given", (path, value) => {
    expect(problemsOf(withAt(full(), path, value))).toEqual([
      `\`${path}\` must be an object of Server Manager's settings`,
    ])
  })

  it("refuses a setting a format's length doesn't take, and takes either kind", () => {
    expect(problemsOf(withAt(full(), "formats[0].length.typo", 30))).toEqual([
      "`formats[0].length.typo` isn't a setting GridMom knows",
    ])
    expect(problemsOf(withAt(full(), "formats[0].length", { kind: "laps", laps: 20 }))).toEqual([])
  })
})
