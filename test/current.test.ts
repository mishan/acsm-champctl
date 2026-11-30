import { describe, expect, it } from "vitest"

import { StaticAcsmReader } from "../src/acsm/client.js"
import { currentChampionship, tellStalePinOnce } from "../src/bot/current.js"
import { championship, raceEvent } from "./support/build.js"

const NOVEMBER = "83b59449-0000-0000-0000-000000000001"
const DECEMBER = "796421f9-0000-0000-0000-000000000002"
const JANUARY = "11111111-0000-0000-0000-000000000003"

const season = (ID: string, Name: string, finished: boolean) =>
  championship({
    ID,
    Name,
    Events: [
      raceEvent(
        finished
          ? { StartedTime: "2026-11-25T19:00:00-08:00", CompletedTime: "2026-11-25T21:00:00-08:00" }
          : {},
      ),
    ],
  })
const november = season(NOVEMBER, "November", true)
const december = season(DECEMBER, "December", false)
const january = season(JANUARY, "January", false)
const decemberUnderway = championship({
  ID: DECEMBER,
  Name: "December",
  Events: [
    raceEvent({
      StartedTime: "2026-12-02T19:00:00-08:00",
      CompletedTime: "2026-12-02T21:00:00-08:00",
    }),
    raceEvent({}),
  ],
})
const decemberPractice = championship({
  ID: DECEMBER,
  Name: "December",
  Events: [raceEvent({ StartedTime: "2026-11-26T12:00:00-08:00" }), raceEvent({})],
})
// Its last round's looping practice open, a week before that round's race.
const novemberLastWeek = championship({
  ID: NOVEMBER,
  Name: "November",
  Events: [raceEvent({ StartedTime: "2026-11-19T12:00:00-08:00" })],
})

describe("the current championship", () => {
  it.each([
    ["no pin, one running", undefined, [november, december], DECEMBER, false],
    ["a pin on a running one, with another running", JANUARY, [december, january], JANUARY, false],
    ["a pin on a finished one, with one running", NOVEMBER, [november, december], DECEMBER, true],
    [
      "a pin on one whose last round has only practice running",
      NOVEMBER,
      [novemberLastWeek, december],
      NOVEMBER,
      false,
    ],
    [
      "for incidents, a pin on a finished one, while the next only has practice open",
      NOVEMBER,
      [november, decemberPractice],
      NOVEMBER,
      false,
      true,
    ],
    [
      "for incidents, a pin on a finished one, once the next has started",
      NOVEMBER,
      [november, decemberUnderway, january],
      DECEMBER,
      true,
      true,
    ],
  ])("%s", async (_, pinned, list, expected, stale, untilNextStarts = false) => {
    const told: string[] = []
    const got = await currentChampionship({
      reader: new StaticAcsmReader(list),
      ...(pinned ? { pinned } : {}),
      untilNextStarts,
      stalePin: (p, used) => told.push(`${p.Name} -> ${used.championship.Name}`),
    })
    expect("problem" in got ? got.problem : got.championshipId).toBe(expected)
    expect(told).toEqual(stale ? ["November -> December"] : [])
  })

  it("refuses to choose between two running when the pin is on a finished one, naming it", async () => {
    const told: string[] = []
    const got = await currentChampionship({
      reader: new StaticAcsmReader([november, december, january]),
      pinned: NOVEMBER,
      stalePin: (p) => told.push(p.Name ?? ""),
    })
    expect("problem" in got && got.problem).toMatch(
      /2 championships running.*December, January\. The one pinned .*, November, is finished\./,
    )
    expect(told).toEqual([])
  })
})

describe("telling the admins about a finished pin", () => {
  it("tells once, however often it's passed over", async () => {
    const told: string[] = []
    const stalePin = tellStalePinOnce((m) => told.push(m))
    for (let i = 0; i < 2; i++) {
      await currentChampionship({
        reader: new StaticAcsmReader([november, december]),
        pinned: NOVEMBER,
        stalePin,
      })
    }
    expect(told).toEqual([
      "discord.livery.championshipId still pins November, which is finished, so /livery is " +
        "using December instead, and /incident will once that has raced a round. Point the pin " +
        "at the next season or remove it before that season is set up: with two running, " +
        "they'll refuse.",
    ])
  })
})
