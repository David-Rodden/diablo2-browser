import { appraiseItem, isTwoHanded, slotOf, TIER_RANK, type Appraisal, type AppraisalContext } from '../../common/items/loot-appraisal.ts'
import { appraisalContextOf } from '../../common/items/loot-context.ts'
import { onlineItemDataToUiInventoryItem } from '../../common/items/item-bridge.ts'
import type { ItemData } from '../../netproto/index.ts'
import type { HudModel } from '../ui-model/hud-model.ts'
import { depositItemsToStash, waitFor } from '../ui-model/stash-deposit.ts'
import type { HudManager } from '../ui/hud-manager.ts'
import type { ClientWorld } from '../world/client-world.ts'
import { runeCube, surplus, type Holding, type RuneCube } from '../../common/items/stash-tidy.ts'
import { freeSpots, planRoom, tidyMoves, type JudgedItem, type Move, type RoomPlan } from './auto-loot.ts'

export interface InventoryCareConfig {
  readonly makeRoom: boolean
  readonly sellJunk: boolean
  readonly stashValuables: boolean
}

export interface InventoryCareHost {
  readonly world: ClientWorld
  readonly hudManager: HudManager
  readonly hudModel: HudModel | null
}

const INVENTORY_BUFFER = 0
const RESTORE_WINDOW_MS = 2500
const INVENTORY_CELLS = 40
const LOOT_ROOM = 12
const GEAR_KINDS = new Set(['magic', 'rare', 'set', 'unique', 'jewel', 'base', 'normal'])
const FUTURE_UPGRADE = 'Better'
const SPARE_KINDS = new Set<Appraisal['kind']>(['charm', 'jewel', 'rune', 'gem', 'magic', 'rare', 'set', 'unique', 'base', 'normal'])
const STASHED_KINDS = new Set<Appraisal['kind']>(['rune', 'gem', 'jewel', 'unique', 'set', 'rare', 'base'])

export const STRAY_SUPPLIES: ReadonlySet<string> = new Set(['vps', 'yps', 'wms', 'opl', 'opm', 'ops', 'gpl', 'gpm', 'gps'])
const POTION = /^(hp|mp)[1-5]$/

export interface PotionKeep {
  readonly hp: number
  readonly mp: number
}

export const surplusSupplies = (items: readonly ItemData[], keep: PotionKeep): ItemData[] => {
  const code = (item: ItemData) => item.code.trim()
  const beyond = (prefix: keyof PotionKeep) => items.filter((item) => POTION.test(code(item)) && code(item).startsWith(prefix)).sort((a, b) => code(b).localeCompare(code(a))).slice(keep[prefix])
  return [...items.filter((item) => STRAY_SUPPLIES.has(code(item))), ...beyond('hp'), ...beyond('mp')]
}

const nameOf = (item: ItemData) => onlineItemDataToUiInventoryItem(item).name || item.code.trim()
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`

interface PendingCursorRestore {
  readonly itemId: number
  readonly x: number
  readonly y: number
  readonly selfId: number
  readonly untilMs: number
}

export class InventoryCare {
  private _config: InventoryCareConfig | null = null
  readonly discarded = new Set<number>()
  private readonly unsold = new Set<number>()
  private readonly refused = new Set<number>()
  hardUp = false
  hold = false
  identifiable = false
  potionKeep: PotionKeep | null = null
  private job: Promise<unknown> | null = null
  private generation = 0
  private pendingRestore: PendingCursorRestore | null = null
  private readonly appraisals = new WeakMap<ItemData, { readonly context: AppraisalContext; readonly appraisal: Appraisal }>()
  private visited: 'vendor' | 'stash' | null = null

  constructor(private readonly host: InventoryCareHost) {}

  get config(): InventoryCareConfig | null {
    return this._config
  }

  set config(next: InventoryCareConfig | null) {
    const prev = this._config
    this._config = next
    if (
      next === null ||
      (prev !== null &&
        ((prev.makeRoom && !next.makeRoom) ||
          (prev.sellJunk && !next.sellJunk) ||
          (prev.stashValuables && !next.stashValuables)))
    ) {
      this.cancel()
    }
  }

  get busy(): boolean {
    return this.job !== null
  }

  cancel(): void {
    this.generation += 1
  }

  reset(): void {
    this.cancel()
    this.visited = null
    this.discarded.clear()
    this.unsold.clear()
    this.refused.clear()
    this.pendingRestore = null
  }

  private hasCursorItem(): boolean {
    return this.host.world.containers.cursor !== null || this.host.hudManager.inventory?.cursorItem != null
  }

  private restoreIfHolding(itemId: number, x: number, y: number): boolean {
    if (this.host.world.containers.cursor?.id !== itemId) return false
    this.host.hudModel?.placeCursorItem(itemId, x, y, INVENTORY_BUFFER)
    if (this.pendingRestore?.itemId === itemId) this.pendingRestore = null
    return true
  }

  private armPendingRestore(itemId: number, x: number, y: number, selfId: number): void {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return
    this.pendingRestore = { itemId, x, y, selfId, untilMs: performance.now() + RESTORE_WINDOW_MS }
  }

  private flushPendingRestore(): boolean {
    const pending = this.pendingRestore
    if (pending === null) return false
    const { world } = this.host
    if (world.isDead || world.selfId !== pending.selfId || performance.now() > pending.untilMs) {
      this.pendingRestore = null
      return false
    }
    if (world.containers.cursor?.id === pending.itemId) {
      this.restoreIfHolding(pending.itemId, pending.x, pending.y)
      return true
    }
    return false
  }

  appraise(item: ItemData): Appraisal {
    const context = appraisalContextOf(this.host.world)
    const hit = this.appraisals.get(item)
    if (hit?.context === context) return hit.appraisal
    const appraisal = appraiseItem(item, context)
    this.appraisals.set(item, { context, appraisal })
    return appraisal
  }

  roomFor(item: ItemData): RoomPlan | null {
    const judged: JudgedItem[] = [...this.host.world.containers.inventory.values()].map((owned) => ({ ...owned, appraisal: this.appraise(owned) }))
    const plan = planRoom(judged, item.invWidth, item.invHeight, this.appraise(item), true)
    return plan?.kind === 'fits' || this.config?.makeRoom === true ? plan : null
  }

  makeRoom(plan: RoomPlan, incoming: ItemData): void {
    if (plan.kind === 'fits' || this.config?.makeRoom !== true || this.host.world.isDead || this.hasCursorItem()) return
    const gen = this.generation
    const { areaId, selfId } = this.host.world
    const canContinue = (): boolean =>
      this.generation === gen &&
      this.config?.makeRoom === true &&
      !this.host.world.isDead &&
      this.host.world.areaId === areaId &&
      this.host.world.selfId === selfId
    this.run(async () => {
      if (plan.kind === 'move') return this.moveAll(plan.moves, canContinue, selfId)
      const dropped: string[] = []
      for (const itemId of plan.itemIds) {
        if (!canContinue() || this.hasCursorItem()) break
        const item = this.host.world.containers.inventory.get(itemId)
        if (item === undefined || !(await this.dropItem(itemId, canContinue, selfId))) break
        this.discarded.add(itemId)
        dropped.push(nameOf(item))
      }
      if (dropped.length > 0) this.toast(`Made room for ${nameOf(incoming)}`, `Dropped ${dropped.join(', ')}`, 'tan')
    })
  }

  tick(): void {
    if (this.flushPendingRestore()) return
    if (this.host.world.isDead) {
      if (this.busy) this.cancel()
      this.visited = null
      return
    }
    const panel = this.host.hudManager.leftPanel
    const visit = panel === 'vendor' || panel === 'stash' ? panel : null
    if (visit === null) this.visited = null
    if (visit === null || visit === this.visited || this.busy || this.hold || this.config === null || this.hasCursorItem()) return
    this.visited = visit
    if (visit === 'vendor' && this.config.sellJunk) this.run(() => this.sellJunk())
    if (visit === 'stash' && this.config.stashValuables) this.run(() => this.stashValuables())
  }

  private run(task: () => Promise<unknown>): void {
    if (this.job !== null) return
    this.job = task()
      .catch(() => undefined)
      .finally(() => {
        this.job = null
      })
  }

  private inventoryWhere(test: (appraisal: Appraisal) => boolean): ItemData[] {
    return [...this.host.world.containers.inventory.values()].filter((item) => test(this.appraise(item)))
  }

  private async sellJunk(): Promise<void> {
    const { world, hudModel, hudManager } = this.host
    if (hudModel === null) return
    const gen = this.generation
    const { areaId, selfId } = world
    const canContinue = (): boolean =>
      this.generation === gen &&
      this.config?.sellJunk === true &&
      hudManager.leftPanel === 'vendor' &&
      !world.isDead &&
      !this.hasCursorItem() &&
      world.areaId === areaId &&
      world.selfId === selfId
    const goldBefore = world.self.gold
    let sold = 0
    for (const item of this.sellable) {
      if (!canContinue()) break
      if (!hudModel.vendorSell(item.id) || !(await waitFor(() => !world.containers.inventory.has(item.id), undefined, () => !canContinue()))) {
        if (canContinue()) this.unsold.add(item.id)
        break
      }
      sold++
    }
    if (sold > 0) this.toast(`Sold ${plural(sold, 'junk item')}`, `+${Math.max(0, world.self.gold - goldBefore).toLocaleString('en-US')} gold`, 'gold')
  }

  get sellable(): ItemData[] {
    const refused = this.inventoryWhere(() => true).filter((item) => this.refused.has(item.id))
    return [...new Set([...this.junk, ...this.clutter, ...this.surplus, ...this.spareSupplies, ...this.excessCharms.filter((charm) => this.appraise(charm).tier !== 'great'), ...refused, ...(this.hardUp ? this.spares : [])])].filter((item) => !this.unsold.has(item.id))
  }

  get stashable(): ItemData[] {
    const spare = this.spareIds()
    const stored = this.inventoryWhere((appraisal) => !appraisal.locked && appraisal.upgradeSlot === undefined && STASHED_KINDS.has(appraisal.kind) && TIER_RANK[appraisal.tier] >= TIER_RANK.good).filter(
      (item) => !spare.has(item.id) && (item.identified || !this.identifiable),
    )
    return [...stored, ...this.excessCharms.filter((charm) => this.appraise(charm).tier === 'great')]
  }

  get excessCharms(): ItemData[] {
    const carried = [...this.host.world.containers.inventory.values()].map((item) => ({ item, appraisal: this.appraise(item) }))
    const isCharm = ({ appraisal }: { readonly appraisal: Appraisal }) => appraisal.kind === 'charm'
    const cellsOf = (item: ItemData) => item.invWidth * item.invHeight
    const budget = INVENTORY_CELLS - LOOT_ROOM - carried.filter((entry) => !isCharm(entry) && entry.appraisal.locked).reduce((cells, { item }) => cells + cellsOf(item), 0)
    const charms = carried.filter((entry) => isCharm(entry) && entry.item.identified).sort((a, b) => b.appraisal.score / cellsOf(b.item) - a.appraisal.score / cellsOf(a.item))
    return charms.reduce<{ readonly used: number; readonly out: ItemData[] }>(({ used, out }, { item }) => (used + cellsOf(item) <= budget ? { used: used + cellsOf(item), out } : { used, out: [...out, item] }), { used: 0, out: [] }).out
  }

  private holdings(): Holding[] {
    const { inventory, stash, cube } = this.host.world.containers
    return [...inventory.values(), ...stash.values(), ...cube.values()].map((item) => ({ item, appraisal: this.appraise(item) }))
  }

  private spareIds(): ReadonlySet<number> {
    return surplus(this.holdings())
  }

  get surplus(): ItemData[] {
    const spare = this.spareIds()
    return [...this.host.world.containers.inventory.values()].filter((item) => spare.has(item.id) && !this.unsold.has(item.id))
  }

  get spareSupplies(): ItemData[] {
    return this.potionKeep === null ? [] : surplusSupplies([...this.host.world.containers.inventory.values()], this.potionKeep)
  }

  get untidy(): ItemData[] {
    const spare = this.spareIds()
    const supplies = this.potionKeep !== null
    const { stash, inventory } = this.host.world.containers
    const free = INVENTORY_CELLS - [...inventory.values()].reduce((cells, item) => cells + item.invWidth * item.invHeight, 0)
    return [...stash.values()]
      .filter((item) => spare.has(item.id) || (this.identifiable && !item.identified) || (supplies && (STRAY_SUPPLIES.has(item.code.trim()) || POTION.test(item.code.trim()))))
      .reduce<ItemData[]>((taken, item) => (free - [...taken, item].reduce((cells, out) => cells + out.invWidth * out.invHeight, 0) >= LOOT_ROOM ? [...taken, item] : taken), [])
  }

  get runeCube(): RuneCube | null {
    return runeCube(this.holdings(), appraisalContextOf(this.host.world).build)
  }

  get spares(): ItemData[] {
    return this.inventoryWhere((appraisal) => (!appraisal.locked || appraisal.kind === 'charm') && appraisal.upgradeSlot === undefined && appraisal.tier !== 'great' && SPARE_KINDS.has(appraisal.kind))
  }

  get clutter(): ItemData[] {
    return this.inventoryWhere((appraisal) => !appraisal.locked && appraisal.tier === 'keep' && GEAR_KINDS.has(appraisal.kind) && !appraisal.reason.startsWith(FUTURE_UPGRADE)).filter((item) => item.identified)
  }

  get armoury(): ItemData[] {
    const { stash, inventory } = this.host.world.containers
    const stored = [...stash.values()].filter((item) => item.identified).map((item) => ({ item, appraisal: this.appraise(item) }))
    const bestPerSlot = new Map(stored.filter(({ appraisal }) => appraisal.upgradeSlot !== undefined).sort((a, b) => a.appraisal.score - b.appraisal.score).map((entry) => [entry.appraisal.upgradeSlot, entry.item]))
    const free = INVENTORY_CELLS - [...inventory.values()].reduce((cells, item) => cells + item.invWidth * item.invHeight, 0)
    const charms = stored.filter(({ appraisal }) => appraisal.kind === 'charm' && TIER_RANK[appraisal.tier] >= TIER_RANK.good).sort((a, b) => b.appraisal.score - a.appraisal.score)
    const room = charms.reduce<ItemData[]>((taken, { item }) => (free - [...taken, item].reduce((cells, charm) => cells + charm.invWidth * charm.invHeight, 0) >= LOOT_ROOM ? [...taken, item] : taken), [])
    return [...bestPerSlot.values(), ...room]
  }

  get upgrades(): ItemData[] {
    return this.inventoryWhere((appraisal) => !appraisal.locked && appraisal.upgradeSlot !== undefined).filter((item) => item.identified && !this.refused.has(item.id))
  }

  private async freeOffhand(item: ItemData, canContinue: () => boolean): Promise<boolean> {
    const { world, hudModel } = this.host
    const shield = [...world.containers.equipment.values()].find((equipped) => slotOf(equipped) === 'weapon2')
    if (!isTwoHanded(item) || shield === undefined) return true
    if (!canContinue() || this.hasCursorItem()) return false
    const spot = freeSpots([...world.containers.inventory.values()], shield.invWidth, shield.invHeight)[0]
    if (hudModel === null || spot === undefined) return false
    hudModel.unequipItem('weapon2')
    const picked = await waitFor(() => world.containers.cursor?.id === shield.id, undefined, () => !canContinue())
    if (!picked || !canContinue()) {
      if (world.containers.cursor?.id === shield.id) hudModel.equipItem(shield.id, 'weapon2')
      return false
    }
    hudModel.placeCursorItem(shield.id, spot.x, spot.y, INVENTORY_BUFFER)
    const placed = await waitFor(() => world.containers.cursor === null, undefined, () => !canContinue())
    if (!placed && world.containers.cursor?.id === shield.id) {
      hudModel.equipItem(shield.id, 'weapon2')
    }
    return placed
  }

  async wearUpgrades(): Promise<number> {
    const { world, hudModel } = this.host
    if (hudModel === null || world.isDead || this.hasCursorItem()) return 0
    const gen = this.generation
    const { areaId, selfId } = world
    const canContinue = (): boolean =>
      this.generation === gen && !world.isDead && world.areaId === areaId && world.selfId === selfId
    let worn = 0
    for (const item of this.upgrades) {
      const slot = this.appraise(item).upgradeSlot
      if (!canContinue() || this.hasCursorItem() || slot === undefined || !(await this.freeOffhand(item, canContinue))) break
      const orig = world.containers.inventory.get(item.id)
      if (!orig) break
      const origX = orig.gridX
      const origY = orig.gridY
      const current = [...world.containers.equipment.values()].find((equipped) => slotOf(equipped) === slot)
      hudModel.pickupItemToCursor(item.id)
      const picked = await waitFor(() => world.containers.cursor?.id === item.id, undefined, () => !canContinue())
      if (!picked || !canContinue()) {
        if (!this.restoreIfHolding(item.id, origX, origY)) this.armPendingRestore(item.id, origX, origY, selfId)
        break
      }
      if (current) hudModel.swapEquipItem(item.id, slot)
      else hudModel.equipItem(item.id, slot)
      const swapped = await waitFor(() => world.containers.cursor?.id !== item.id, undefined, () => !canContinue())
      if (!canContinue()) {
        this.restoreIfHolding(item.id, origX, origY)
        break
      }
      if (!swapped) this.refused.add(item.id)
      if (!(await this.stowCursor(canContinue))) break
      if (swapped) worn++
    }
    if (worn > 0) this.toast(`Equipped ${plural(worn, 'upgrade')}`, '', 'green')
    return worn
  }

  private async stowCursor(canContinue: () => boolean): Promise<boolean> {
    const { world, hudModel } = this.host
    const held = world.containers.cursor
    if (held === null || hudModel === null) return held === null
    const spot = freeSpots(world.containers.inventory.values(), held.invWidth, held.invHeight)[0]
    if (spot) hudModel.placeCursorItem(held.id, spot.x, spot.y, INVENTORY_BUFFER)
    else if (canContinue()) hudModel.dropItem(held.id)
    else return false
    return waitFor(() => world.containers.cursor === null)
  }

  get junk(): ItemData[] {
    return this.inventoryWhere((appraisal) => appraisal.tier === 'junk' && !appraisal.locked)
  }

  private async stashValuables(): Promise<void> {
    const { world, hudModel, hudManager } = this.host
    if (hudModel === null || this.hasCursorItem()) return
    const gen = this.generation
    const { areaId, selfId } = world
    const valuables = this.stashable
    const moved = await depositItemsToStash(
      hudModel,
      valuables,
      () =>
        this.generation === gen &&
        this.config?.stashValuables === true &&
        hudManager.leftPanel === 'stash' &&
        world.areaId === areaId &&
        world.selfId === selfId,
      {
        onInFlightPickupAbort: (item) => this.armPendingRestore(item.id, item.gridX, item.gridY, selfId),
      },
    )
    if (moved > 0) this.toast(`Stashed ${plural(moved, 'valuable')}`, valuables.slice(0, moved).map(nameOf).join(', '), 'green')
  }

  private async moveAll(moves: readonly Move[], canContinue: () => boolean, selfId: number): Promise<boolean> {
    for (const { itemId, x, y } of moves) if (!(await this.moveItem(itemId, x, y, canContinue, selfId))) return false
    return true
  }

  get repacking(): readonly Move[] | null {
    return tidyMoves([...this.host.world.containers.inventory.values()])
  }

  async repack(): Promise<boolean> {
    const moves = this.repacking
    const { world } = this.host
    if (moves === null || this.busy || world.isDead || this.hasCursorItem()) return false
    const gen = this.generation
    const { areaId, selfId } = world
    const canContinue = (): boolean => this.generation === gen && !world.isDead && world.areaId === areaId && world.selfId === selfId
    let tidied = false
    this.run(async () => {
      tidied = await this.moveAll(moves, canContinue, selfId)
      if (tidied) this.toast('Tidied the bags', `Moved ${plural(moves.length, 'item')} to make room`, 'tan')
    })
    await this.job
    return tidied
  }

  private async moveItem(itemId: number, x: number, y: number, canContinue: () => boolean, selfId: number): Promise<boolean> {
    const { world, hudModel } = this.host
    if (hudModel === null || !canContinue() || this.hasCursorItem()) return false
    const orig = world.containers.inventory.get(itemId)
    if (!orig) return false
    const origX = orig.gridX
    const origY = orig.gridY
    hudModel.pickupItemToCursor(itemId)
    const picked = await waitFor(() => world.containers.cursor?.id === itemId, undefined, () => !canContinue())
    if (!picked || !canContinue()) {
      if (!this.restoreIfHolding(itemId, origX, origY)) this.armPendingRestore(itemId, origX, origY, selfId)
      return false
    }
    hudModel.placeCursorItem(itemId, x, y, INVENTORY_BUFFER)
    const placed = await waitFor(
      () => {
        const stored = world.containers.inventory.get(itemId)
        return stored?.gridX === x && stored?.gridY === y && world.containers.cursor === null
      },
      undefined,
      () => !canContinue(),
    )
    if (!placed) this.restoreIfHolding(itemId, origX, origY)
    return placed
  }

  private async dropItem(itemId: number, canContinue: () => boolean, selfId: number): Promise<boolean> {
    const { world, hudModel } = this.host
    if (hudModel === null || !canContinue() || this.hasCursorItem()) return false
    const orig = world.containers.inventory.get(itemId)
    if (!orig) return false
    const origX = orig.gridX
    const origY = orig.gridY
    hudModel.pickupItemToCursor(itemId)
    const picked = await waitFor(() => world.containers.cursor?.id === itemId, undefined, () => !canContinue())
    if (!picked || !canContinue()) {
      if (!this.restoreIfHolding(itemId, origX, origY)) this.armPendingRestore(itemId, origX, origY, selfId)
      return false
    }
    hudModel.dropItem(itemId)
    const dropped = await waitFor(
      () => world.containers.cursor === null && !world.containers.inventory.has(itemId),
      undefined,
      () => !canContinue(),
    )
    if (!dropped) this.restoreIfHolding(itemId, origX, origY)
    return dropped
  }

  private toast(title: string, detail: string, color: 'tan' | 'gold' | 'green'): void {
    this.host.hudManager.toasts.push({ title, detail, color }, performance.now())
  }
}
