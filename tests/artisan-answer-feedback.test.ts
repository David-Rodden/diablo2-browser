/** Fork-only: artisan refusal and no-answer feedback on top of the server-authoritative confirm flow. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ClientWorld } from '../src/client/world/client-world.ts'
import { HudManager } from '../src/client/ui/hud-manager.ts'
import { HudModel } from '../src/client/ui-model/hud-model.ts'
import { type ClientCommand, type ItemData } from '../src/netproto/index.ts'

function createArtisanTestHarness() {
  const world = new ClientWorld()
  const hud = new HudManager()
  const commands: ClientCommand[] = []
  const model = new HudModel({
    world,
    hudManager: hud,
    onCommand: (cmd) => {
      commands.push(cmd)
      world.noteOutgoingCommand(cmd)
    },
  })
  world.apply({
    type: 'UnitAssign',
    isSelf: true,
    unit: {
      unitType: 'player',
      id: 1,
      classId: 4, // Barbarian
      name: 'Tester',
      x: 5100,
      y: 5050,
      lifePct: 128,
      mode: 1,
    },
  })
  world.apply({ type: 'StatSet', stat: 12, value: 35, param: 0 })
  return { world, hud, model, commands }
}

function clickHud(hud: HudManager, x: number, y: number, button = 0): void {
  hud.handleHudMouseDown({
    clientX: x,
    clientY: y,
    _logicalX: x,
    _logicalY: y,
    button,
    shiftKey: false,
    ctrlKey: false,
    defaultPrevented: false,
    preventDefault: () => {},
    stopPropagation: () => {},
  } as unknown as MouseEvent)
}

function clickAndReleaseHud(hud: HudManager, x: number, y: number): void {
  clickHud(hud, x, y)
  hud.handleHudMouseUp(x, y, 0)
}

function makeItemData(overrides: Partial<ItemData> & { id: number; code: string }): ItemData {
  return {
    itemId: overrides.id,
    opcode: 0x9c,
    action: 0,
    category: 0,
    flags: 0x10,
    rawFlags: 0x10,
    version: 100,
    location: 0,
    container: 'inventory',
    bodyLoc: 0,
    equippedSlot: 0,
    gridX: 0,
    gridY: 0,
    storePage: 1,
    storagePage: 1,
    worldX: 0,
    worldY: 0,
    x: 0,
    y: 0,
    rawCode: `${overrides.code} `,
    compact: false,
    simple: false,
    identified: true,
    socketed: false,
    ethereal: false,
    runeword: false,
    personalized: false,
    isEar: false,
    newItem: false,
    starterItem: false,
    broken: false,
    inSocket: false,
    equipped: false,
    socketedChildCount: 0,
    usedSockets: 0,
    totalSockets: 0,
    quality: 2,
    invWidth: 1,
    invHeight: 1,
    stats: [],
    setBonusStats: [],
    runewordStats: [],
    ...overrides,
  }
}

describe('Artisan answer feedback', () => {
  beforeEach(() => {
    let nowMs = 3_000_000
    vi.spyOn(performance, 'now').mockImplementation(() => (nowMs += 500))
  })
  afterEach(() => vi.restoreAllMocks())

  it('Charsi imbue shows the rare the server puts in the inventory, not a client-made copy on the cursor', () => {
    const { world, hud, model, commands } = createArtisanTestHarness()
    const charsiId = 5154
    world.apply({ type: 'UnitAssign', unit: { unitType: 'monster', id: charsiId, classId: 154, x: 5104, y: 5050, lifePct: 128, mode: 1 } })
    Object.assign(world, { _hasQuestInfo: true })
    world.quests[3] = 0x0002
    const sword = makeItemData({ id: 8001, code: 'ssd', quality: 2, ilvl: 12, invWidth: 1, invHeight: 3, location: 4, container: 'cursor' })
    world.containers.applyItemEvent(0x02, sword, 'cursor', 1)
    model.syncFromWorld()
    world.noteOutgoingCommand({ type: 'NpcInit', target: { unitType: 1, id: charsiId } })
    model.handleNpcMenuAction('imbue', charsiId)
    clickAndReleaseHud(hud, 167, 160)
    commands.length = 0
    clickAndReleaseHud(hud, 138, 240)
    expect(commands).toEqual([{ type: 'NpcEntityAction', action: 0, npcId: charsiId, complement: 8001 }])
    expect(world.containers.cursor).toMatchObject({ id: 8001, quality: 2 })

    const rare = makeItemData({ id: 8100, code: 'ssd', quality: 6, ilvl: 39, invWidth: 1, invHeight: 3, gridX: 3, x: 3 })
    world.apply({ type: 'CursorClear', unitType: 0, id: 1 })
    world.apply({ type: 'ItemEvent', action: 0x04, item: rare, itemId: 8100, container: 'inventory' })
    world.apply({ type: 'OpenUi', unitId: charsiId, unitType: 1, uiId: 6, extra: 0 })
    model.syncFromWorld()

    expect(world.containers.cursor).toBeNull()
    expect(hud.inventory.cursorItem).toBeNull()
    expect(world.containers.allById.get(8100)).toMatchObject({ quality: 6 })
    expect(world.containers.allById.has(8001)).toBe(false)
  })

  it('Charsi imbue keeps the original item when the server never answers', () => {
    const { world, hud, model } = createArtisanTestHarness()
    const charsiId = 5154
    world.apply({ type: 'UnitAssign', unit: { unitType: 'monster', id: charsiId, classId: 154, x: 5104, y: 5050, lifePct: 128, mode: 1 } })
    Object.assign(world, { _hasQuestInfo: true })
    world.quests[3] = 0x0002
    world.containers.applyItemEvent(0x02, makeItemData({ id: 8001, code: 'ssd', quality: 2, invWidth: 1, invHeight: 3, location: 4, container: 'cursor' }), 'cursor', 1)
    model.syncFromWorld()
    world.noteOutgoingCommand({ type: 'NpcInit', target: { unitType: 1, id: charsiId } })
    model.handleNpcMenuAction('imbue', charsiId)
    clickAndReleaseHud(hud, 167, 160)
    clickAndReleaseHud(hud, 138, 240)
    expect(world.containers.cursor).toMatchObject({ id: 8001, quality: 2 })
    expect(world.quests[3] & 0x0002).toBe(0x0002)
  })

  const imbueWithCharsi = () => {
    const harness = createArtisanTestHarness()
    const { world, hud, model } = harness
    world.apply({ type: 'UnitAssign', unit: { unitType: 'monster', id: 5154, classId: 154, x: 5104, y: 5050, lifePct: 128, mode: 1 } })
    Object.assign(world, { _hasQuestInfo: true })
    world.quests[3] = 0x0002
    world.containers.applyItemEvent(0x02, makeItemData({ id: 8001, code: 'ssd', quality: 2, invWidth: 1, invHeight: 3, location: 4, container: 'cursor' }), 'cursor', 1)
    model.syncFromWorld()
    world.noteOutgoingCommand({ type: 'NpcInit', target: { unitType: 1, id: 5154 } })
    model.handleNpcMenuAction('imbue', 5154)
    clickAndReleaseHud(hud, 167, 160)
    clickAndReleaseHud(hud, 138, 240)
    return harness
  }
  const lastMessage = (world: ClientWorld) => world.messageLog.at(-1)?.text

  it('says so in red when Charsi refuses the item', () => {
    const { world } = imbueWithCharsi()
    world.apply({ type: 'OpenUi', unitId: 5154, unitType: 1, uiId: 7, extra: 0 })
    expect(lastMessage(world)).toBe("Charsi can't imbue that item.")
  })

  it('says so when Charsi never answers, and stays quiet once she does', () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    try {
      const silent = imbueWithCharsi()
      vi.advanceTimersByTime(3100)
      expect(lastMessage(silent.world)).toBe("Charsi didn't answer. Stand next to Charsi and try again.")
      const answered = imbueWithCharsi()
      answered.world.apply({ type: 'CursorClear', unitType: 0, id: 1 })
      answered.world.apply({ type: 'OpenUi', unitId: 5154, unitType: 1, uiId: 6, extra: 0 })
      vi.advanceTimersByTime(3100)
      expect(answered.world.messageLog.some((entry) => entry.text.includes("didn't answer"))).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })
})
