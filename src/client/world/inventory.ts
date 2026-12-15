/**
 * Client Item Containers (`src/client/world/inventory.ts`).
 *
 * Tracks items across all 1.13c containers (`inventory`, `equipment`, `belt`,
 * `stash`, `cube`, `cursor`, `tradeSelf`, `tradePartner`, `merc`, `shop`, `ground`,
 * and `sockets`) driven by `ServerEvent` (`ItemEvent` / `UnitRemove`).
 */

import type { ItemContainer, ItemData } from '../../netproto/index.ts'
export type { ItemContainer, ItemData } from '../../netproto/index.ts'
import { resolveOnlineItemReqLevel } from '../../common/items/item-bridge.ts'
import { resolveWeaponBase113c } from '../../common/units/char-anim-speed.ts'
import type { CharacterClassCode } from '../../common/units/classes.ts'

const CHARM_ITEM_CODES_113C = new Set(['cm1', 'cm2', 'cm3'])

/**
 * D2Common.#10332 (`0x6FD72470`, lookup table at `0x6FDEF028`, count 8 at `0x6FDEF020`),
 * called by `D2Client.dll 0x6FB31B70` to populate `[0x6FBCBF58]` / `[0x6FBCBF5C]` (active weapon slot 4/5).
 */
const WEAPON_CLASS_ENUM_10332: Readonly<Record<string, number>> = Object.freeze({
  bow: 1,
  '1hs': 2,
  '1ht': 3,
  stf: 4,
  '2hs': 5,
  '2ht': 6,
  xbw: 7,
  ht1: 12,
})

/** Resolves the 1.13c `D2Common.#10332` weapon-class enum stored in `[0x6FBCBF58]`/`[0x6FBCBF5C]`, or `0`. */
export function resolveWeaponClassEnum10332(code: string | undefined | null): number {
  const wclass = (resolveWeaponBase113c(code)?.wclass ?? '').trim().toLowerCase()
  return WEAPON_CLASS_ENUM_10332[wclass] ?? 0
}

/** Optional live-world context passed into `applyItemEvent` for strict 1.13c ownership & shop isolation. */
export interface ApplyItemEventOptions {
  /**
   * Local player's active hireling unit ID (`0` when the local player has no mercenary).
   * Any `ownerType === 1` item with a non-zero `ownerId !== selfMercId` is isolated in
   * `remoteEquipmentByMercId` and never touches local `merc`, `mercBySlot`, `cursor`, or `allById`.
   */
  readonly selfMercId?: number | undefined
  /**
   * Whether the local NPC vendor/gamble shop window is open (`D2Client.dll [0x6FBC9721] != 0`).
   * When `false`, S2C `0x9C` actions `0x0B` (AddToShop) and `0x0C` (RemoveFromShop) return cleanly.
   */
  readonly shopOpen?: boolean | undefined
}

const ITEM_FLAG_NOEQUIP_113C = 0x4000

function clearNoEquipFlag113c(item: ItemData): Partial<ItemData> {
  const out: { rawFlags?: number; flags?: ItemData['flags'] } = {}
  if (typeof item.rawFlags === 'number' && (item.rawFlags & ITEM_FLAG_NOEQUIP_113C) !== 0) {
    out.rawFlags = (item.rawFlags & ~ITEM_FLAG_NOEQUIP_113C) >>> 0
  }
  if (typeof item.flags === 'number' && (item.flags & ITEM_FLAG_NOEQUIP_113C) !== 0) {
    out.flags = (item.flags & ~ITEM_FLAG_NOEQUIP_113C) >>> 0
  }
  return out
}

function getBodySlot(item: ItemData): number {
  return item.bodyLoc || item.equippedSlot || (item as { equipSlot?: number }).equipSlot || 0
}

function getOppositeHandSlot(slot: number): number {
  return slot === 4 ? 5 : slot === 5 ? 4 : slot === 11 ? 12 : slot === 12 ? 11 : 0
}

function getSwapCounterpartSlot(slot: number): number {
  return slot === 4 ? 11 : slot === 11 ? 4 : slot === 5 ? 12 : slot === 12 ? 5 : 0
}

export interface ClientItemContainers {
  readonly inventory: ReadonlyMap<number, ItemData>
  readonly equipment: ReadonlyMap<number, ItemData>
  readonly equipmentBySlot: ReadonlyMap<number, ItemData>
  readonly remoteEquipmentByPlayerId: ReadonlyMap<number, ReadonlyMap<number, ItemData>>
  readonly remoteEquipmentByMercId?: ReadonlyMap<number, ReadonlyMap<number, ItemData>>
  readonly belt: ReadonlyMap<number, ItemData>
  readonly beltBySlot: ReadonlyMap<number, ItemData>
  readonly stash: ReadonlyMap<number, ItemData>
  readonly cube: ReadonlyMap<number, ItemData>
  readonly cursor: ItemData | null
  readonly tradeSelf: ReadonlyMap<number, ItemData>
  readonly tradePartner: ReadonlyMap<number, ItemData>
  readonly tradeGrid: readonly ItemData[]
  readonly partnerTradeGrid: readonly ItemData[]
  readonly merc: ReadonlyMap<number, ItemData>
  readonly mercBySlot: ReadonlyMap<number, ItemData>
  readonly shop: ReadonlyMap<number, ItemData>
  readonly ground: ReadonlyMap<number, ItemData>
  readonly sockets: ReadonlyMap<number, readonly ItemData[]>
  readonly allById: ReadonlyMap<number, ItemData>
  /** Tracked active weapon slot 4/5 word (`D2Client.dll [0x6fbcbf58]` / `[0x6fbcbf5c]`, zeroed by S2C 0x9D action 0x11). */
  readonly activeWeaponSlot4?: number
  readonly activeWeaponSlot5?: number
  /**
   * Bumped by every mutating entry point (applyItemEvent / remove* / clear*).
   * #941: consumers cache derived views (e.g. self equipment appearance) keyed on
   * this revision instead of re-deriving them every rendered frame.
   */
  readonly revision?: number
  /**
   * Bumped whenever any local player / HUD item container (`inventory`, `equipment`,
   * `belt`, `stash`, `cube`, `cursor`, `tradeSelf`, `tradePartner`, `merc`, `shop`,
   * `sockets`) mutates (#940 HUD container dirty-tracking & toUiItem fast cache).
   */
  readonly hudRevision?: number
  clearCursor(): ItemData | null
  clearEquipment?(): number[]
  clearActiveInventoryCharms?(playerLevel?: number, charClassCode?: CharacterClassCode | null): number[]
  clearGround(): void
  clearMerc(): number[]
  setSelfMercId?(mercId: number): void
  removeMercEquipment?(mercId: number): number[]
  applyItemEvent(
    action: number | string,
    item: ItemData,
    container: ItemContainer,
    selfId?: number,
    options?: ApplyItemEventOptions,
  ): void
  removeItemById(itemId: number): ItemData | undefined
  removeGroundItemById(itemId: number): ItemData | undefined
  removeShopItemById?(itemId: number): ItemData | undefined
}

class RevisionTrackedMap<K, V> extends Map<K, V> {
  private readonly onMutate: (() => void) | undefined

  constructor(onMutate?: () => void) {
    super()
    this.onMutate = onMutate
  }

  override set(key: K, value: V): this {
    super.set(key, value)
    this.onMutate?.()
    return this
  }

  override delete(key: K): boolean {
    const deleted = super.delete(key)
    if (deleted) {
      this.onMutate?.()
    }
    return deleted
  }

  override clear(): void {
    const hadEntries = this.size > 0
    super.clear()
    if (hadEntries) {
      this.onMutate?.()
    }
  }
}

class MercContainerMap extends RevisionTrackedMap<number, ItemData> {
  private readonly bySlot: Map<number, ItemData>

  constructor(bySlot: Map<number, ItemData>, onMutate?: () => void) {
    super(onMutate)
    this.bySlot = bySlot
  }

  override get(key: number): ItemData | undefined {
    return super.get(key) ?? this.bySlot.get(key)
  }

  override has(key: number): boolean {
    return super.has(key) || this.bySlot.has(key)
  }
}

export class ClientInventoryManager implements ClientItemContainers {
  /** See ClientItemContainers.revision (#941 derived-view caching). */
  revision = 0
  /** See ClientItemContainers.hudRevision (#940 HUD container dirty-tracking). */
  hudRevision = 0
  private readonly bumpHudRevision = (): void => {
    this.revision++
    this.hudRevision++
  }
  readonly inventory = new RevisionTrackedMap<number, ItemData>(this.bumpHudRevision)
  readonly equipment = new RevisionTrackedMap<number, ItemData>(this.bumpHudRevision)
  readonly equipmentBySlot = new RevisionTrackedMap<number, ItemData>(this.bumpHudRevision)
  readonly remoteEquipmentByPlayerId = new Map<number, Map<number, ItemData>>()
  private readonly remoteEquipmentByItemId = new Map<number, { playerId: number; slot: number }>()
  /** Equipment of non-local hirelings/monsters keyed by `mercId -> (bodyLoc -> ItemData)`, isolated from local `merc` & `allById`. */
  readonly remoteEquipmentByMercId = new Map<number, Map<number, ItemData>>()
  private readonly remoteEquipmentByMercItemId = new Map<number, { mercId: number; slot: number }>()
  /** Socketed children of isolated remote-mercenary equipment keyed by parent `itemId`. */
  readonly remoteMercSockets = new Map<number, ItemData[]>()
  /** Socketed children of remote-player equipment that collided with a local parent/child ID. */
  private readonly remotePlayerSockets = new Map<number, ItemData[]>()
  /** Item IDs most recently equipped on a remote merc while also held locally (routes subsequent `0x9D 0x13` to `remoteMercSockets`). */
  private readonly remoteMercShadowedIds = new Set<number>()
  /** Item IDs most recently equipped on a remote player while also held locally (routes subsequent `0x9D 0x13` to `remotePlayerSockets`). */
  private readonly remotePlayerShadowedIds = new Set<number>()
  private _selfMercId = 0

  get selfMercId(): number {
    return this._selfMercId
  }

  /**
   * Updates the local player's active mercenary unit ID (`0x81 AssignMerc` / `0x7A AddPet(7)`).
   * If `0x9D 0x06`/`0x13` equipment packets arrived before ownership was announced
   * (`D2Client.dll 0x6FB36540` attaches directly onto `FindUnit(1, ownerId)->pInventory`
   * regardless of arrival order), promotes them cleanly into local `merc`/`mercBySlot`/`sockets`.
   */
  setSelfMercId(mercId: number): void {
    const nextId = Number.isInteger(mercId) && mercId > 0 ? mercId : 0
    this._selfMercId = nextId
    if (nextId <= 0) {
      return
    }
    const pending = this.remoteEquipmentByMercId.get(nextId)
    if (!pending) {
      return
    }
    this.remoteEquipmentByMercId.delete(nextId)
    this.revision++
    this.hudRevision++
    for (const [slot, eq] of pending.entries()) {
      const pendingKids = this.remoteMercSockets.get(eq.id)
      this.releaseRemoteMercItemIndex(eq.id, nextId, true)
      if (this.isHeldInPlayerNonMercContainer(eq.id)) {
        continue
      }
      if (slot > 0) {
        const occupied = this.mercBySlot.get(slot)
        if (occupied && occupied.id !== eq.id) {
          continue
        }
        this.mercBySlot.set(slot, eq)
      }
      this.merc.set(eq.id, eq)
      this.allById.set(eq.id, eq)
      if (pendingKids && pendingKids.length > 0 && !this.sockets.has(eq.id)) {
        const normalizedKids = pendingKids.map((child) => {
          const storedChild: ItemData = {
            ...child,
            ownerType: 4,
            ownerId: eq.id,
            location: 6,
            container: 'socket',
            inSocket: true,
          }
          if (!this.isHeldInPlayerNonMercContainer(storedChild.id)) {
            this.allById.set(storedChild.id, storedChild)
          }
          return storedChild
        })
        this.sockets.set(eq.id, normalizedKids)
      } else {
        this.syncEmbeddedSocketChildren(eq)
      }
    }
  }
  readonly belt = new RevisionTrackedMap<number, ItemData>(this.bumpHudRevision)
  readonly beltBySlot = new RevisionTrackedMap<number, ItemData>(this.bumpHudRevision)
  readonly stash = new RevisionTrackedMap<number, ItemData>(this.bumpHudRevision)
  readonly cube = new RevisionTrackedMap<number, ItemData>(this.bumpHudRevision)
  private _cursor: ItemData | null = null
  get cursor(): ItemData | null {
    return this._cursor
  }
  set cursor(val: ItemData | null) {
    if (this._cursor !== val) {
      this._cursor = val
      this.revision++
      this.hudRevision++
    }
  }
  readonly tradeSelf = new RevisionTrackedMap<number, ItemData>(this.bumpHudRevision)
  readonly tradePartner = new RevisionTrackedMap<number, ItemData>(this.bumpHudRevision)
  readonly mercBySlot = new RevisionTrackedMap<number, ItemData>(this.bumpHudRevision)
  readonly merc = new MercContainerMap(this.mercBySlot, this.bumpHudRevision)
  readonly shop = new RevisionTrackedMap<number, ItemData>(this.bumpHudRevision)
  readonly ground = new Map<number, ItemData>()
  readonly sockets = new RevisionTrackedMap<number, ItemData[]>(this.bumpHudRevision)
  /** Active weapon slot 4/5 indicator (`D2Client.dll [0x6fbcbf58]` / `[0x6fbcbf5c]`, zeroed on 0x9D action 0x11 `0x6fb358e2`/`0x6fb358f2`). */
  activeWeaponSlot4 = 0
  activeWeaponSlot5 = 0
  readonly allById = new Map<number, ItemData>()

  get tradeGrid(): readonly ItemData[] {
    return [...this.tradeSelf.values()]
  }

  get partnerTradeGrid(): readonly ItemData[] {
    return [...this.tradePartner.values()]
  }

  /**
   * Clears the cursor item and removes it from `allById` / `sockets`
   * (D2Client.dll 0x6fb5db70 -> 0x6fb32f50: INVENTORY_GetCursorItem,
   * INVENTORY_SetCursorItem(pInventory, NULL), D2CLIENT_FreeUnit(pCursorItem)).
   */
  clearCursor(): ItemData | null {
    const prev = this.cursor
    if (!prev) {
      return null
    }
    this.removeItemById(prev.id)
    this.deleteSocketChildren(prev.id)
    this.cursor = null
    return prev
  }

  private deleteSocketChildren(parentId: number): number[] {
    const socketChildren = this.sockets.get(parentId)
    if (!socketChildren) {
      return []
    }
    this.sockets.delete(parentId)
    const deleted: number[] = []
    for (const child of socketChildren) {
      if (
        !this.isHeldInNonGroundContainer(child.id) &&
        !this.ground.has(child.id) &&
        !this.remoteEquipmentByItemId.has(child.id)
      ) {
        this.allById.delete(child.id)
        deleted.push(child.id)
      }
    }
    return deleted
  }

  private hasMercItemId(itemId: number): boolean {
    return Map.prototype.has.call(this.merc, itemId)
  }

  private isDirectlyInPlayerNonMercContainer(itemId: number): boolean {
    return (
      this.cursor?.id === itemId ||
      this.inventory.has(itemId) ||
      this.equipment.has(itemId) ||
      this.belt.has(itemId) ||
      this.stash.has(itemId) ||
      this.cube.has(itemId) ||
      this.tradeSelf.has(itemId)
    )
  }

  private isSocketChildOfLocal(itemId: number, includeMerc: boolean): boolean {
    for (const [parentId, children] of this.sockets.entries()) {
      if (
        !this.isDirectlyInPlayerNonMercContainer(parentId) &&
        !(includeMerc && this.hasMercItemId(parentId))
      ) {
        continue
      }
      for (const child of children) {
        if (child.id === itemId) {
          return true
        }
      }
    }
    return false
  }

  isHeldInPlayerNonMercContainer(itemId: number): boolean {
    return this.isDirectlyInPlayerNonMercContainer(itemId) || this.isSocketChildOfLocal(itemId, false)
  }

  isHeldInLocalPlayerContainer(itemId: number): boolean {
    return (
      this.isDirectlyInPlayerNonMercContainer(itemId) ||
      this.hasMercItemId(itemId) ||
      this.isSocketChildOfLocal(itemId, true)
    )
  }

  private isHeldInNonGroundContainer(itemId: number): boolean {
    return (
      this.isHeldInLocalPlayerContainer(itemId) ||
      this.tradePartner.has(itemId) ||
      this.shop.has(itemId)
    )
  }

  private isHeldOutsideLocalEquipAndCursor(itemId: number): boolean {
    return (
      this.inventory.has(itemId) ||
      this.stash.has(itemId) ||
      this.cube.has(itemId) ||
      this.belt.has(itemId) ||
      this.tradeSelf.has(itemId) ||
      this.tradePartner.has(itemId) ||
      this.shop.has(itemId) ||
      this.hasMercItemId(itemId) ||
      this.ground.has(itemId) ||
      this.isSocketChildOfLocal(itemId, true)
    )
  }

  private deleteIfUnheld(itemId: number): void {
    if (
      !this.isHeldInNonGroundContainer(itemId) &&
      !this.ground.has(itemId) &&
      !this.remoteEquipmentByItemId.has(itemId)
    ) {
      this.allById.delete(itemId)
      this.deleteSocketChildren(itemId)
    }
  }

  private removeLocalEquipmentItem(itemId: number, reqSlot = 0): ItemData | undefined {
    let prev = this.equipment.get(itemId)
    this.equipment.delete(itemId)
    if (prev) {
      const s = getBodySlot(prev)
      if (s > 0 && this.equipmentBySlot.get(s)?.id === itemId) {
        this.equipmentBySlot.delete(s)
      }
    }
    if (reqSlot > 0 && this.equipmentBySlot.get(reqSlot)?.id === itemId) {
      prev ??= this.equipmentBySlot.get(reqSlot)
      this.equipmentBySlot.delete(reqSlot)
    }
    for (const [s, eq] of this.equipmentBySlot.entries()) {
      if (eq.id === itemId) {
        prev ??= eq
        this.equipmentBySlot.delete(s)
      }
    }
    return prev
  }

  private releaseRemotePlayerItemIndex(itemId: number, ownerId: number | undefined, deleteSocketKids: boolean): void {
    const cur = this.remoteEquipmentByItemId.get(itemId)
    if (cur && (ownerId === undefined || cur.playerId === ownerId)) {
      this.remoteEquipmentByItemId.delete(itemId)
      for (const [pid, slots] of this.remoteEquipmentByPlayerId.entries()) {
        let found = false
        for (const [s, eq] of slots.entries()) {
          if (eq.id === itemId) {
            this.remoteEquipmentByItemId.set(itemId, { playerId: pid, slot: s })
            found = true
            break
          }
        }
        if (found) break
      }
    }
    if (!this.remoteEquipmentByItemId.has(itemId)) {
      this.remotePlayerShadowedIds.delete(itemId)
      if (deleteSocketKids) {
        this.remotePlayerSockets.delete(itemId)
      }
    }
  }

  private releaseRemoteMercItemIndex(itemId: number, mercId: number | undefined, deleteSocketKids: boolean): void {
    const cur = this.remoteEquipmentByMercItemId.get(itemId)
    if (cur && (mercId === undefined || cur.mercId === mercId)) {
      this.remoteEquipmentByMercItemId.delete(itemId)
      for (const [mid, slots] of this.remoteEquipmentByMercId.entries()) {
        let found = false
        for (const [s, eq] of slots.entries()) {
          if (eq.id === itemId) {
            this.remoteEquipmentByMercItemId.set(itemId, { mercId: mid, slot: s })
            found = true
            break
          }
        }
        if (found) break
      }
    }
    if (!this.remoteEquipmentByMercItemId.has(itemId)) {
      this.remoteMercShadowedIds.delete(itemId)
      if (deleteSocketKids) {
        this.remoteMercSockets.delete(itemId)
      }
    }
  }

  private removeRemotePlayerItem(itemId: number, ownerId?: number, reqSlot = 0, deleteSocketKids = true): ItemData | undefined {
    let prev: ItemData | undefined
    const remoteLoc = this.remoteEquipmentByItemId.get(itemId)
    if (remoteLoc && (!ownerId || remoteLoc.playerId === ownerId)) {
      const playerSlots = this.remoteEquipmentByPlayerId.get(remoteLoc.playerId)
      if (playerSlots && playerSlots.get(remoteLoc.slot)?.id === itemId) {
        prev = playerSlots.get(remoteLoc.slot)
        playerSlots.delete(remoteLoc.slot)
        if (playerSlots.size === 0) {
          this.remoteEquipmentByPlayerId.delete(remoteLoc.playerId)
        }
      }
    }
    if (ownerId) {
      const playerSlots = this.remoteEquipmentByPlayerId.get(ownerId)
      if (playerSlots) {
        if (reqSlot > 0 && playerSlots.get(reqSlot)?.id === itemId) {
          prev ??= playerSlots.get(reqSlot)
          playerSlots.delete(reqSlot)
        }
        for (const [s, eq] of playerSlots.entries()) {
          if (eq.id === itemId) {
            prev ??= eq
            playerSlots.delete(s)
          }
        }
        if (playerSlots.size === 0) {
          this.remoteEquipmentByPlayerId.delete(ownerId)
        }
      }
    }
    this.releaseRemotePlayerItemIndex(itemId, ownerId, deleteSocketKids)
    if (
      !this.isHeldInNonGroundContainer(itemId) &&
      !this.ground.has(itemId) &&
      !this.remoteEquipmentByItemId.has(itemId)
    ) {
      prev ??= this.allById.get(itemId)
      this.allById.delete(itemId)
      if (deleteSocketKids) {
        this.deleteSocketChildren(itemId)
      }
    }
    return prev
  }

  private removeRemoteMercItem(itemId: number, ownerId?: number, reqSlot = 0, deleteSocketKids = true): ItemData | undefined {
    let prev: ItemData | undefined
    const remoteLoc = this.remoteEquipmentByMercItemId.get(itemId)
    if (remoteLoc && (!ownerId || remoteLoc.mercId === ownerId)) {
      const mercSlots = this.remoteEquipmentByMercId.get(remoteLoc.mercId)
      if (mercSlots && mercSlots.get(remoteLoc.slot)?.id === itemId) {
        prev = mercSlots.get(remoteLoc.slot)
        mercSlots.delete(remoteLoc.slot)
        if (mercSlots.size === 0) {
          this.remoteEquipmentByMercId.delete(remoteLoc.mercId)
        }
      }
    }
    if (ownerId) {
      const mercSlots = this.remoteEquipmentByMercId.get(ownerId)
      if (mercSlots) {
        if (reqSlot > 0 && mercSlots.get(reqSlot)?.id === itemId) {
          prev ??= mercSlots.get(reqSlot)
          mercSlots.delete(reqSlot)
        }
        for (const [s, eq] of mercSlots.entries()) {
          if (eq.id === itemId) {
            prev ??= eq
            mercSlots.delete(s)
          }
        }
        if (mercSlots.size === 0) {
          this.remoteEquipmentByMercId.delete(ownerId)
        }
      }
    }
    this.releaseRemoteMercItemIndex(itemId, ownerId, deleteSocketKids)
    return prev
  }

  private removeLocalMercItem(itemId: number, reqSlot = 0, deleteSocketKids = true): ItemData | undefined {
    let prev: ItemData | undefined = Map.prototype.get.call(this.merc, itemId) as ItemData | undefined
    if (reqSlot > 0 && this.mercBySlot.get(reqSlot)?.id === itemId) {
      prev ??= this.mercBySlot.get(reqSlot)
      this.mercBySlot.delete(reqSlot)
    }
    for (const [s, m] of this.mercBySlot.entries()) {
      if (m.id === itemId) {
        prev ??= m
        this.mercBySlot.delete(s)
      }
    }
    this.merc.delete(itemId)
    if (!this.isHeldInNonGroundContainer(itemId) && !this.ground.has(itemId)) {
      this.allById.delete(itemId)
      if (deleteSocketKids) {
        this.deleteSocketChildren(itemId)
      }
    }
    return prev
  }

  private removeBeltItem(itemId: number): ItemData | undefined {
    let prev = this.belt.get(itemId)
    this.belt.delete(itemId)
    if (prev) {
      const bSlot = prev.gridX ?? prev.x ?? 0
      if (this.beltBySlot.get(bSlot)?.id === itemId) {
        this.beltBySlot.delete(bSlot)
      }
    }
    for (const [slot, b] of this.beltBySlot.entries()) {
      if (b.id === itemId) {
        prev ??= b
        this.beltBySlot.delete(slot)
      }
    }
    return prev
  }

  private removeContainerGridOrCursorItem(itemId: number): ItemData | undefined {
    const prev =
      this.inventory.get(itemId) ??
      this.stash.get(itemId) ??
      this.cube.get(itemId) ??
      this.tradeSelf.get(itemId) ??
      this.tradePartner.get(itemId) ??
      (this.cursor?.id === itemId ? this.cursor : undefined)
    this.inventory.delete(itemId)
    this.stash.delete(itemId)
    this.cube.delete(itemId)
    this.tradeSelf.delete(itemId)
    this.tradePartner.delete(itemId)
    if (this.cursor?.id === itemId) {
      this.cursor = null
    }
    return prev
  }

  /**
   * Removes an item ONLY if it is currently in the NPC shop (`this.shop`).
   * Matches `D2Client.dll 0x6FB34167` (`D2Common.#10646(pNpcInv, pItem)`): never touches player containers.
   */
  removeShopItemById(itemId: number): ItemData | undefined {
    const existing = this.shop.get(itemId)
    if (!existing) {
      return undefined
    }
    this.revision++
    this.shop.delete(itemId)
    this.deleteIfUnheld(itemId)
    return existing
  }

  /**
   * Removes all tracked equipment for a remote hireling/monster (`UnitRemove` or `S2C 0x92`),
   * without touching local `merc`, `mercBySlot`, or local `allById`.
   */
  removeMercEquipment(mercId: number): number[] {
    const mercSlots = this.remoteEquipmentByMercId.get(mercId)
    if (!mercSlots) return []
    this.revision++
    const entries = [...mercSlots.values()]
    this.remoteEquipmentByMercId.delete(mercId)
    const removed: number[] = []
    for (const eq of entries) {
      removed.push(eq.id)
      const socketChildren = this.remoteMercSockets.get(eq.id)
      this.releaseRemoteMercItemIndex(eq.id, mercId, true)
      if (socketChildren && !this.remoteEquipmentByMercItemId.has(eq.id)) {
        for (const child of socketChildren) {
          removed.push(child.id)
        }
      }
    }
    return removed
  }

  private syncEmbeddedSocketChildren(host: ItemData): void {
    const embedded = (host as { socketedItems?: readonly ItemData[] }).socketedItems
    if (!Array.isArray(embedded) || embedded.length === 0) {
      return
    }
    const existing = this.sockets.get(host.id)
    if (existing && existing.length >= embedded.length) {
      return
    }
    const normalized: ItemData[] = embedded.map((child) => {
      const storedChild: ItemData = {
        ...child,
        ownerType: 4,
        ownerId: host.id,
        location: 6,
        container: 'socket',
        inSocket: true,
      }
      const existingById = this.allById.get(storedChild.id)
      const ownedByOtherLocal =
        this.isHeldInLocalPlayerContainer(storedChild.id) &&
        !(existingById?.container === 'socket' && existingById.ownerId === host.id)
      if (!ownedByOtherLocal) {
        this.allById.set(storedChild.id, storedChild)
      }
      return storedChild
    })
    this.sockets.set(host.id, normalized)
  }

  /**
   * Removes an item from whichever container currently holds it.
   */
  removeItemById(itemId: number): ItemData | undefined {
    this.revision++
    const existing = this.allById.get(itemId)
    this.allById.delete(itemId)
    this.inventory.delete(itemId)
    if (this.equipment.has(itemId)) {
      const eq = this.equipment.get(itemId)!
      this.equipment.delete(itemId)
      const slot = eq.bodyLoc || eq.equippedSlot || (eq as { equipSlot?: number }).equipSlot || 0
      if (this.equipmentBySlot.get(slot)?.id === itemId) {
        this.equipmentBySlot.delete(slot)
      }
    }
    if (this.remoteEquipmentByItemId.has(itemId)) {
      const remoteLoc = this.remoteEquipmentByItemId.get(itemId)!
      this.remoteEquipmentByItemId.delete(itemId)
      const playerSlots = this.remoteEquipmentByPlayerId.get(remoteLoc.playerId)
      if (playerSlots && playerSlots.get(remoteLoc.slot)?.id === itemId) {
        playerSlots.delete(remoteLoc.slot)
        if (playerSlots.size === 0) {
          this.remoteEquipmentByPlayerId.delete(remoteLoc.playerId)
        }
      }
    }
    for (const [playerId, playerSlots] of this.remoteEquipmentByPlayerId.entries()) {
      for (const [slot, eq] of playerSlots.entries()) {
        if (eq.id === itemId) {
          playerSlots.delete(slot)
        }
      }
      if (playerSlots.size === 0) {
        this.remoteEquipmentByPlayerId.delete(playerId)
      }
    }
    this.remotePlayerSockets.delete(itemId)
    this.remotePlayerShadowedIds.delete(itemId)
    if (this.belt.has(itemId)) {
      const b = this.belt.get(itemId)!
      this.belt.delete(itemId)
      const bSlot = b.gridX ?? b.x ?? 0
      if (this.beltBySlot.get(bSlot)?.id === itemId) {
        this.beltBySlot.delete(bSlot)
      }
    }
    for (const [slot, b] of this.beltBySlot.entries()) {
      if (b.id === itemId) {
        this.beltBySlot.delete(slot)
      }
    }
    this.stash.delete(itemId)
    this.cube.delete(itemId)
    if (this.cursor?.id === itemId) {
      this.cursor = null
    }
    this.tradeSelf.delete(itemId)
    this.tradePartner.delete(itemId)
    if (this.hasMercItemId(itemId)) {
      const m = Map.prototype.get.call(this.merc, itemId) as ItemData | undefined
      this.merc.delete(itemId)
      if (m) {
        const slot = getBodySlot(m)
        if (this.mercBySlot.get(slot)?.id === itemId) {
          this.mercBySlot.delete(slot)
        }
      }
    }
    for (const [slot, m] of this.mercBySlot.entries()) {
      if (m.id === itemId) {
        this.mercBySlot.delete(slot)
      }
    }
    this.shop.delete(itemId)
    this.ground.delete(itemId)
    for (const [parentId, children] of this.sockets.entries()) {
      const idx = children.findIndex(c => c.id === itemId)
      if (idx !== -1) {
        const next = children.filter(c => c.id !== itemId)
        this.hudRevision++
        if (next.length === 0) {
          this.sockets.delete(parentId)
        } else {
          this.sockets.set(parentId, next)
        }
      }
    }
    return existing
  }

  /**
   * Removes an item ONLY if it is currently on the ground (`this.ground`).
   * Matches D2Client.dll 0x6fb5ca40 -> 0x6fb56ef0 -> 0x6fb32550 (`DUNGEON_FindUnitInRoom`):
   * ground unit removal/pruning never removes items residing in player containers (`inventory`,
   * `equipment`, `belt`, `stash`, `cube`, `cursor`, `merc`, `tradeSelf`, `tradePartner`, `shop`).
   */
  removeGroundItemById(itemId: number): ItemData | undefined {
    this.revision++
    const existing = this.ground.get(itemId)
    if (!existing) {
      return undefined
    }
    this.ground.delete(itemId)
    this.deleteIfUnheld(itemId)
    return existing
  }

  /**
   * Removes all tracked equipment for a remote player when that player leaves the area (`UnitRemove`)
   * or dies (`S2C 0x74 PlayerCorpseAssign`, `D2Client.dll 0x6fac9603..0x6fac96cd`).
   * Returns all removed item IDs (including socketed children).
   */
  removePlayerEquipment(playerId: number): number[] {
    this.revision++
    const playerSlots = this.remoteEquipmentByPlayerId.get(playerId)
    if (!playerSlots) return []
    const entries = [...playerSlots.values()]
    this.remoteEquipmentByPlayerId.delete(playerId)
    for (const eq of entries) {
      if (this.remoteEquipmentByItemId.get(eq.id)?.playerId === playerId) {
        this.remoteEquipmentByItemId.delete(eq.id)
      }
      if (!this.remoteEquipmentByItemId.has(eq.id)) {
        this.remotePlayerShadowedIds.delete(eq.id)
      }
    }
    const removed: number[] = []
    for (const eq of entries) {
      removed.push(eq.id)
      const isolatedKids = this.remotePlayerSockets.get(eq.id)
      if (isolatedKids) {
        for (const child of isolatedKids) {
          removed.push(child.id)
        }
        this.remotePlayerSockets.delete(eq.id)
      }
      if (
        !this.isHeldInNonGroundContainer(eq.id) &&
        !this.ground.has(eq.id) &&
        !this.remoteEquipmentByItemId.has(eq.id)
      ) {
        this.allById.delete(eq.id)
        for (const childId of this.deleteSocketChildren(eq.id)) {
          removed.push(childId)
        }
      }
    }
    return removed
  }

  /**
   * Applies an `ItemEvent` from `0x9C` (`WorldItemAction`) or `0x9D` (`OwnedItemAction`),
   * as well as loopback semantic actions (`'remove'`, `'sell'`, etc.).
   */
  applyItemEvent(
    action: number | string,
    item: ItemData,
    container: ItemContainer,
    selfId?: number,
    options?: ApplyItemEventOptions,
  ): void {
    this.revision++
    if (action === 'remove' || action === 'sell') {
      this.removeItemById(item.id)
      this.deleteSocketChildren(item.id)
      return
    }
    const isPlayerOwnerType =
      item.ownerType === undefined || item.ownerType === 0 || item.ownerType === 'player'
    const isRemotePlayerOwner =
      (item.ownerType === 0 || item.ownerType === 'player') &&
      item.ownerId !== undefined &&
      item.ownerId !== 0 &&
      selfId !== undefined &&
      selfId !== 0 &&
      item.ownerId !== selfId
    const isUnassignedSelfPlayerOwner =
      (item.ownerType === 0 || item.ownerType === 'player') &&
      item.ownerId !== undefined &&
      item.ownerId !== 0 &&
      selfId === 0
    // Strictly matches D2Client.dll `cmp owner, gpPlayerUnit` (`0x6FB35FEE`, `0x6FB36311`, `0x6FB3670F`, `0x6FB358C8`):
    // NEVER evaluates true when gpPlayerUnit is unassigned (selfId === 0 with explicit ownerId), for remote
    // players, for mercenaries (`ownerType === 1`), or for other non-player owners.
    const isRemoteOrUnassignedPlayer = isRemotePlayerOwner || isUnassignedSelfPlayerOwner
    const isLocalPlayerOwner = isPlayerOwnerType && !isRemoteOrUnassignedPlayer
    const isMercOwnerType = item.ownerType === 1 || item.ownerType === 'monster'
    const isItemOwnerType = item.ownerType === 4 || item.ownerType === 'item'
    const effectiveSelfMercId =
      options?.selfMercId !== undefined ? options.selfMercId : this._selfMercId
    const isRemoteMercOwner =
      isMercOwnerType &&
      item.ownerId !== undefined &&
      item.ownerId !== 0 &&
      (effectiveSelfMercId === 0 || item.ownerId !== effectiveSelfMercId)
    const isLocalMercOwner = isMercOwnerType && !isRemoteMercOwner
    const isOtherNonPlayerOwner = !isPlayerOwnerType && !isMercOwnerType

    const numericFlags =
      typeof item.rawFlags === 'number'
        ? item.rawFlags
        : typeof item.flags === 'number'
          ? item.flags
          : 0
    const isDeleted =
      (numericFlags & 0x20) !== 0 ||
      Boolean(
        typeof item.flags === 'object' &&
          item.flags !== null &&
          (item.flags as { deleted?: boolean }).deleted,
      )

    // 0x9C actions 0x0B (AddToShop) & 0x0C (RemoveFromShop) — D2Client.dll 0x6FB34080:
    // - 0x6FB3409B: bInvPage == 0xFF (raw storePage === 0) -> early return.
    // - 0x6FB340A6: shop UI closed ([0x6FBC9721] == 0) -> early return.
    // - 0x6FB34145..0x6FB341D3 (0x0C): remove ONLY if item resides in NPC shop inventory (#10646);
    //   NEVER delete from player containers (equipment/inventory/stash/cube/belt/cursor/merc/sockets).
    // - 0x6FB34207..0x6FB342F4 (0x0B): update/insert inside shop ONLY; never steal a live player-owned item.
    // Unconditional on `action === 0x0b || action === 0x0c` so `location === 6` cannot bypass shop gates.
    if (action === 0x0b || action === 0x0c) {
      if (item.storePage === 0) {
        return
      }
      if (options?.shopOpen === false) {
        return
      }
      if (action === 0x0c) {
        this.removeShopItemById(item.id)
        return
      }
      if (this.isHeldInLocalPlayerContainer(item.id)) {
        return
      }
      const rawIdentified0b =
        item.identified !== undefined
          ? Boolean(item.identified)
          : ((item.rawFlags ?? 0) & 0x10) !== 0
      const storedShop: ItemData = {
        ...item,
        container: 'shop',
        identified: rawIdentified0b,
        isGambleMystery: !rawIdentified0b,
        ...(rawIdentified0b
          ? {
              flags: typeof item.flags === 'number' ? ((item.flags | 0x10) >>> 0) : (item.flags as any),
              rawFlags: (((item.rawFlags ?? 0) | 0x10) >>> 0),
            }
          : {
              flags: typeof item.flags === 'number' ? ((item.flags & ~0x10) >>> 0) : (item.flags as any),
              rawFlags: (((item.rawFlags ?? 0) & ~0x10) >>> 0),
            }),
      }
      this.shop.set(storedShop.id, storedShop)
      this.allById.set(storedShop.id, storedShop)
      this.syncEmbeddedSocketChildren(storedShop)
      return
    }

    // 0x9C action 0x0A (D2Client.dll 0x6fb5e122 -> 0x6fb32320):
    // In-place item reload (stack/quantity/stat refresh via D2Common.#11145), NOT socketing.
    // On miss (#11145 error), removes item unit (0x6fb56ef0) without inserting into sockets.get(0).
    // On hit, replaces in its existing container and clears cursor (#10466(pInv, 0)) when
    // D2Common.#10197(D2Common.#10838(pItem), 0x8) == 0 (ITEM_FLAG_INSOCKET clear, 0x6fb323c9..0x6fb323dd).
    if (action === 0x0a) {
      if (isOtherNonPlayerOwner) {
        return
      }
      if (isRemoteMercOwner) {
        const mercId = item.ownerId!
        const mercSlots = this.remoteEquipmentByMercId.get(mercId)
        if (mercSlots) {
          for (const [mSlot, existingRemote] of mercSlots.entries()) {
            if (existingRemote.id === item.id) {
              mercSlots.set(mSlot, {
                ...existingRemote,
                ...item,
                container: existingRemote.container,
                ownerType: item.ownerType ?? existingRemote.ownerType,
                ownerId: item.ownerId ?? existingRemote.ownerId,
                bodyLoc: item.bodyLoc || existingRemote.bodyLoc,
                equippedSlot: item.equippedSlot || existingRemote.equippedSlot,
              })
              break
            }
          }
        }
        return
      }
      if (isRemoteOrUnassignedPlayer) {
        const playerId = item.ownerId
        const playerSlots = playerId ? this.remoteEquipmentByPlayerId.get(playerId) : undefined
        if (playerSlots) {
          for (const [pSlot, existingRemote] of playerSlots.entries()) {
            if (existingRemote.id === item.id) {
              const updatedRemote: ItemData = {
                ...existingRemote,
                ...item,
                container: existingRemote.container,
                ownerType: item.ownerType ?? existingRemote.ownerType,
                ownerId: item.ownerId ?? existingRemote.ownerId,
                bodyLoc: item.bodyLoc || existingRemote.bodyLoc,
                equippedSlot: item.equippedSlot || existingRemote.equippedSlot,
              }
              playerSlots.set(pSlot, updatedRemote)
              if (!this.isHeldInLocalPlayerContainer(item.id)) {
                this.allById.set(item.id, updatedRemote)
              }
              break
            }
          }
        }
        return
      }
      if (isLocalMercOwner) {
        if (this.hasMercItemId(item.id)) {
          const existingMerc = Map.prototype.get.call(this.merc, item.id) as ItemData | undefined
          if (existingMerc) {
            const updatedMerc: ItemData = {
              ...existingMerc,
              ...item,
              container: 'merc',
              ownerType: item.ownerType ?? existingMerc.ownerType,
              ownerId: item.ownerId ?? existingMerc.ownerId,
              bodyLoc: item.bodyLoc || existingMerc.bodyLoc,
              equippedSlot: item.equippedSlot || existingMerc.equippedSlot,
            }
            this.merc.set(item.id, updatedMerc)
            for (const [mSlot, mItem] of this.mercBySlot.entries()) {
              if (mItem.id === item.id) this.mercBySlot.set(mSlot, updatedMerc)
            }
            if (!this.isHeldInPlayerNonMercContainer(item.id)) {
              this.allById.set(item.id, updatedMerc)
            }
            this.revision++
            this.hudRevision++
          }
        }
        return
      }
      if (!isLocalPlayerOwner) {
        return
      }
      const remoteMercLoc = this.remoteEquipmentByMercItemId.get(item.id)
      if (remoteMercLoc && !this.allById.has(item.id) && item.ownerType === undefined) {
        const mercSlots = this.remoteEquipmentByMercId.get(remoteMercLoc.mercId)
        const existingRemote = mercSlots?.get(remoteMercLoc.slot)
        if (existingRemote) {
          mercSlots!.set(remoteMercLoc.slot, {
            ...existingRemote,
            ...item,
            container: existingRemote.container,
            ownerType: item.ownerType ?? existingRemote.ownerType,
            ownerId: item.ownerId ?? existingRemote.ownerId,
            bodyLoc: item.bodyLoc || existingRemote.bodyLoc,
            equippedSlot: item.equippedSlot || existingRemote.equippedSlot,
          })
        }
        return
      }
      const existing = this.allById.get(item.id)
      if (!existing) {
        if (isLocalPlayerOwner) {
          this.removeItemById(item.id)
          this.deleteSocketChildren(item.id)
        }
        return
      }
      const hasExplicitRawFlags = typeof item.rawFlags === 'number'
      const hasExplicitNumFlags = typeof item.flags === 'number'
      const nextIdentified =
        item.identified !== undefined
          ? Boolean(item.identified)
          : hasExplicitRawFlags
            ? ((item.rawFlags! & 0x10) !== 0)
            : Boolean(existing.identified)
      const baseRaw = hasExplicitRawFlags
        ? item.rawFlags!
        : hasExplicitNumFlags
          ? (item.flags as number)
          : (existing.rawFlags ?? 0)
      const nextRawFlags = (nextIdentified ? baseRaw | 0x10 : baseRaw & ~0x10) >>> 0
      const hasInSocketBit =
        hasExplicitRawFlags || hasExplicitNumFlags
          ? (nextRawFlags & 0x08) !== 0
          : (item.inSocket ?? existing.inSocket) === true || (nextRawFlags & 0x08) !== 0
      const reloaded: ItemData = {
        ...existing,
        ...item,
        container: existing.container,
        ownerType: item.ownerType ?? existing.ownerType,
        ownerId: item.ownerId ?? existing.ownerId,
        bodyLoc: item.bodyLoc || existing.bodyLoc,
        equippedSlot: item.equippedSlot || existing.equippedSlot,
        identified: nextIdentified,
        inSocket: hasInSocketBit,
        rawFlags: nextRawFlags,
        ...(hasExplicitNumFlags
          ? { flags: (nextIdentified ? (item.flags as number) | 0x10 : (item.flags as number) & ~0x10) >>> 0 }
          : typeof existing.flags === 'number'
            ? { flags: nextRawFlags }
            : {}),
      }
      const id = reloaded.id
      if (this.inventory.has(id)) this.inventory.set(id, reloaded)
      if (this.stash.has(id)) this.stash.set(id, reloaded)
      if (this.cube.has(id)) this.cube.set(id, reloaded)
      if (this.belt.has(id)) {
        this.belt.set(id, reloaded)
        for (const [bSlot, bItem] of this.beltBySlot.entries()) {
          if (bItem.id === id) this.beltBySlot.set(bSlot, reloaded)
        }
      }
      if (this.equipment.has(id)) {
        this.equipment.set(id, reloaded)
        for (const [eSlot, eItem] of this.equipmentBySlot.entries()) {
          if (eItem.id === id) this.equipmentBySlot.set(eSlot, reloaded)
        }
      }
      if (this.hasMercItemId(id)) {
        this.merc.set(id, reloaded)
        for (const [mSlot, mItem] of this.mercBySlot.entries()) {
          if (mItem.id === id) this.mercBySlot.set(mSlot, reloaded)
        }
      }
      if (this.shop.has(id)) this.shop.set(id, reloaded)
      if (this.tradeSelf.has(id)) this.tradeSelf.set(id, reloaded)
      if (this.tradePartner.has(id)) this.tradePartner.set(id, reloaded)
      if (this.ground.has(id)) this.ground.set(id, reloaded)
      const remoteLoc = this.remoteEquipmentByItemId.get(id)
      if (remoteLoc && !this.isHeldInLocalPlayerContainer(id)) {
        this.remoteEquipmentByPlayerId.get(remoteLoc.playerId)?.set(remoteLoc.slot, reloaded)
      }
      for (const [parentId, children] of this.sockets.entries()) {
        const idx = children.findIndex((c) => c.id === id)
        if (idx >= 0) {
          const nextChildren = [...children]
          nextChildren[idx] = reloaded
          this.sockets.set(parentId, nextChildren)
        }
      }
      if (this.cursor?.id === id) this.cursor = reloaded
      this.allById.set(id, reloaded)
      if (reloaded.container !== 'socket') {
        this.syncEmbeddedSocketChildren(reloaded)
      }
      if (!hasInSocketBit && isLocalPlayerOwner && this.cursor !== null) {
        if (this.cursor.id !== id) {
          this.clearCursor()
        } else {
          this.cursor = null
        }
      }
      this.revision++
      this.hudRevision++
      return
    }

    // 0x9D action 0x11 AutoUnequip (D2Client.dll 0x6fb5e923 -> 0x6fb35710):
    // Unequips from body slot; for non-local owners (remote player / local or remote merc) returns after unequip
    // (0x6fb358c8: cmp edi, gpPlayer; jne ret). For the local player: clears activeWeaponSlot4/5
    // ([0x6fbcbf58]/[0x6fbcbf5c]) on bodyLoc 4/5, places item into inventory page 0 (storePage 1)
    // via D2Common.#11107/#10405/#10058 (NEVER belt), and clears cursor via #10466(pInv, 0).
    if (action === 0x11) {
      const reqSlot = getBodySlot(item)
      if (isRemotePlayerOwner || isUnassignedSelfPlayerOwner) {
        this.removeRemotePlayerItem(item.id, item.ownerId, reqSlot)
        return
      }
      if (isRemoteMercOwner) {
        this.removeRemoteMercItem(item.id, item.ownerId, reqSlot)
        return
      }
      if (isLocalMercOwner) {
        this.removeLocalMercItem(item.id, reqSlot)
        return
      }
      if (!isLocalPlayerOwner) {
        // D2Client.dll 0x6fb35879/0x6fb358c8 (`cmp edi, gpPlayer; jne ret`): non-{player,merc} owners
        // can never match gpPlayer, so never mutate local inventory, weapon slots, or cursor.
        return
      }
      const prevEq = this.equipment.get(item.id) ?? (reqSlot > 0 ? this.equipmentBySlot.get(reqSlot) : undefined)
      const unequipSlot = reqSlot || (prevEq ? getBodySlot(prevEq) : 0)
      if (unequipSlot === 4) {
        this.activeWeaponSlot4 = 0
      } else if (unequipSlot === 5) {
        this.activeWeaponSlot5 = 0
      }
      this.removeItemById(item.id)
      this.remoteMercShadowedIds.delete(item.id)
      this.remotePlayerShadowedIds.delete(item.id)
      if (unequipSlot > 0 && this.equipmentBySlot.get(unequipSlot)?.id === item.id) {
        this.equipmentBySlot.delete(unequipSlot)
      }
      const isIdentified =
        item.identified !== undefined ? Boolean(item.identified) : (numericFlags & 0x10) !== 0
      const cleanedRaw = ((numericFlags & ~0x01) | (isIdentified ? 0x10 : 0)) >>> 0
      const nextRawFlags = (isIdentified ? cleanedRaw : cleanedRaw & ~0x10) >>> 0
      const storedInv: ItemData = {
        ...item,
        container: 'inventory',
        location: 0,
        storePage: 1,
        bodyLoc: 0,
        equippedSlot: 0,
        equipped: false,
        gridX: item.gridX ?? item.x,
        gridY: item.gridY ?? item.y,
        identified: isIdentified,
        rawFlags: nextRawFlags,
        ...(typeof item.flags === 'number'
          ? {
              flags: (isIdentified
                ? (item.flags & ~0x01) | 0x10
                : item.flags & ~0x11) >>> 0,
            }
          : {}),
      }
      this.inventory.set(storedInv.id, storedInv)
      this.allById.set(storedInv.id, storedInv)
      this.syncEmbeddedSocketChildren(storedInv)
      if (this.cursor !== null) {
        if (this.cursor.id !== storedInv.id) {
          this.clearCursor()
        } else {
          this.cursor = null
        }
      }
      return
    }

    // 0x05 RemoveFromContainer (D2Client.dll 0x6fb344f0):
    // Container-scoped removal (inventory/stash/cube/tradeSelf/tradePartner/cursor); never removes items
    // exclusively in equipment/merc/shop/ground, and never allows remote players/mercs to delete local
    // items or hijack the local player's cursor.
    if (action === 0x05) {
      if (isRemoteMercOwner || isOtherNonPlayerOwner) {
        return
      }
      if (container === 'tradePartner' || (this.tradePartner.has(item.id) && !this.isHeldInLocalPlayerContainer(item.id))) {
        if (this.tradePartner.delete(item.id)) {
          this.deleteIfUnheld(item.id)
        }
        return
      }
      if (isLocalMercOwner) {
        this.removeLocalMercItem(item.id)
        return
      }
      if (!isLocalPlayerOwner) {
        return
      }
      if (isDeleted || container !== 'cursor' || this.cursor?.id === item.id || this.tradePartner.has(item.id)) {
        const removed = this.removeContainerGridOrCursorItem(item.id)
        if (removed !== undefined) {
          this.deleteIfUnheld(item.id)
        }
        return
      }
      // Pickup from container grid to local player cursor (IFLAG_DELETED clear, container === 'cursor').
      const removedFromGrid = this.removeContainerGridOrCursorItem(item.id)
      if (removedFromGrid === undefined && (this.equipment.has(item.id) || this.hasMercItemId(item.id))) {
        return
      }
      if (removedFromGrid === undefined) {
        this.ground.delete(item.id)
        this.shop.delete(item.id)
      }
      this.remoteMercShadowedIds.delete(item.id)
      this.remotePlayerShadowedIds.delete(item.id)
      const cursorItem05: ItemData = {
        ...item,
        container: 'cursor',
      }
      this.cursor = cursorItem05
      this.allById.set(item.id, cursorItem05)
      this.syncEmbeddedSocketChildren(cursorItem05)
      return
    }

    // 0x08 Unequip (D2Client.dll 0x6fb35ed0), 0x09 SwapBodyItem IFLAG_SWITCHOUT (0x6fb369e0 -> 0x6fb34300),
    // and 0x16 OwnedToCursor (0x6fb33790):
    // At 0x6fb35fee / 0x6fb34437 / 0x6fb34497, D2Client strictly checks `cmp owner, gpPlayerUnit`.
    // For ANY non-local owner (remote players, remote mercs, AND local mercs), removes/frees ONLY from
    // that owner's equipment and NEVER touches the local player's cursor!
    // Only for gpPlayerUnit does it clear activeWeaponSlot4/5 (0x6fb3601c..0x6fb3602a), delete on
    // IFLAG_DELETED (0x20), else move to cursor and clear ITEMFLAG_NOEQUIP (0x4000, 0x6fb360ea..0x6fb36105).
    const isSwapBodySwitchOut =
      action === 0x09 &&
      (((numericFlags & 0x80) !== 0 && (numericFlags & 0x40) === 0) ||
        container === 'cursor' ||
        item.location === 4)
    if (action === 0x08 || isSwapBodySwitchOut || action === 0x16) {
      const reqSlot = getBodySlot(item)
      if (isRemoteOrUnassignedPlayer) {
        this.removeRemotePlayerItem(item.id, item.ownerId, reqSlot)
        return
      }
      if (isRemoteMercOwner) {
        this.removeRemoteMercItem(item.id, item.ownerId, reqSlot)
        return
      }
      if (isLocalMercOwner) {
        this.removeLocalMercItem(item.id, reqSlot)
        return
      }
      if (!isLocalPlayerOwner) {
        return
      }
      // 0x08 Unequip (0x6FB35F4B) & 0x09 SwitchOut (0x6FB34365) look up exclusively via
      // D2Common.#11139(pInv, bBodyLoc): strictly equipment-scoped so non-equipped items in
      // stash/inventory/cube/belt/merc/shop/ground/sockets are NEVER deleted or stolen onto cursor.
      if (action === 0x08 || isSwapBodySwitchOut) {
        const removedEq = this.removeLocalEquipmentItem(item.id, reqSlot)
        const isHeldElsewhere = this.isHeldOutsideLocalEquipAndCursor(item.id)
        const unequipSlot = (removedEq ? getBodySlot(removedEq) : 0) || reqSlot
        if (removedEq !== undefined || (reqSlot > 0 && !isHeldElsewhere)) {
          if (unequipSlot === 4) {
            this.activeWeaponSlot4 = 0
          } else if (unequipSlot === 5) {
            this.activeWeaponSlot5 = 0
          }
        }
        if (isDeleted) {
          if (removedEq !== undefined) {
            this.deleteIfUnheld(item.id)
          }
          return
        }
        if (removedEq === undefined && isHeldElsewhere) {
          return
        }
        this.remoteMercShadowedIds.delete(item.id)
        this.remotePlayerShadowedIds.delete(item.id)
        const cursorItem: ItemData = {
          ...item,
          ...(action === 0x08 ? clearNoEquipFlag113c(item) : {}),
          container: 'cursor',
          location: 4,
          bodyLoc: 0,
          equippedSlot: 0,
        }
        this.cursor = cursorItem
        this.allById.set(item.id, cursorItem)
        this.syncEmbeddedSocketChildren(cursorItem)
        return
      }
      // 0x16 OwnedToCursor (D2Client.dll 0x6FB33790): frees/recreates by itemId onto gpPlayer cursor.
      const prevEq16 = this.equipment.get(item.id)
      const unequipSlot16 = reqSlot || (prevEq16 ? getBodySlot(prevEq16) : 0)
      if (unequipSlot16 === 4) {
        this.activeWeaponSlot4 = 0
      } else if (unequipSlot16 === 5) {
        this.activeWeaponSlot5 = 0
      }
      if (isDeleted) {
        const remoteLoc = this.remoteEquipmentByItemId.get(item.id)
        if (
          remoteLoc &&
          item.ownerId !== undefined &&
          item.ownerId !== 0 &&
          remoteLoc.playerId !== item.ownerId
        ) {
          this.removeLocalEquipmentItem(item.id, reqSlot)
          if (this.cursor?.id === item.id) {
            this.cursor = null
          }
          return
        }
        this.removeItemById(item.id)
        this.deleteSocketChildren(item.id)
        return
      }
      this.removeItemById(item.id)
      this.remoteMercShadowedIds.delete(item.id)
      this.remotePlayerShadowedIds.delete(item.id)
      const cursorItem16: ItemData = {
        ...item,
        container: 'cursor',
        location: 4,
        bodyLoc: 0,
        equippedSlot: 0,
      }
      this.cursor = cursorItem16
      this.allById.set(item.id, cursorItem16)
      this.syncEmbeddedSocketChildren(cursorItem16)
      return
    }

    // 0x0F RemoveFromBelt (D2Client.dll 0x6fb32c60):
    // Strictly targets gpPlayer's belt inventory (0x6fb32c81 / 0x6fb32d07 #10646); never removes items
    // residing solely in other containers (equipment/inventory/stash/cube/merc/shop/ground).
    if (action === 0x0f) {
      if (!isLocalPlayerOwner) {
        return
      }
      if (isDeleted || (container !== 'cursor' && item.location !== 4)) {
        const removedBelt = this.removeBeltItem(item.id)
        if (removedBelt !== undefined) {
          this.deleteIfUnheld(item.id)
        }
        return
      }
      const removedBelt = this.removeBeltItem(item.id)
      if (removedBelt === undefined && (this.isHeldInNonGroundContainer(item.id) || this.ground.has(item.id))) {
        return
      }
      this.remoteMercShadowedIds.delete(item.id)
      this.remotePlayerShadowedIds.delete(item.id)
      const cursorBeltItem: ItemData = {
        ...item,
        container: 'cursor',
      }
      this.cursor = cursorBeltItem
      this.allById.set(item.id, cursorBeltItem)
      this.syncEmbeddedSocketChildren(cursorBeltItem)
      return
    }

    // Remaining cursor-placement actions (0x01 GroundToCursor, 0x02 cursor, 0x12 ToCursor, 0x00/0x04 cursor):
    // STRICTLY gated on `isLocalPlayerOwner` so non-local players and mercenaries can never hijack local cursor.
    if (
      action === 0x01 ||
      (action === 0x02 && (container === 'cursor' || item.location === 4)) ||
      action === 0x12 ||
      ((action === 0x00 || action === 0x04) && (container === 'cursor' || item.location === 4))
    ) {
      if (!isLocalPlayerOwner) {
        return
      }
      this.removeItemById(item.id)
      this.remoteMercShadowedIds.delete(item.id)
      this.remotePlayerShadowedIds.delete(item.id)
      const cursorItem: ItemData = {
        ...item,
        container: 'cursor',
      }
      this.cursor = cursorItem
      this.allById.set(item.id, cursorItem)
      this.syncEmbeddedSocketChildren(cursorItem)
      return
    }

    const isBodyEquipAction =
      action === 0x06 ||
      action === 0x07 ||
      action === 0x08 ||
      action === 0x09 ||
      action === 0x14 ||
      action === 0x17
    let effectiveContainer = container
    if (isMercOwnerType && (effectiveContainer === 'equipment' || isBodyEquipAction)) {
      effectiveContainer = 'merc'
    } else if (isRemoteOrUnassignedPlayer && isBodyEquipAction) {
      // Force remote-player body-equip actions into isolated `equipment` regardless of malformed
      // wire `location` (e.g. `loc=3` ground or `loc=6` socket) so they never touch local containers.
      effectiveContainer = 'equipment'
    } else if (effectiveContainer === 'trade') {
      // Per D2Common.dll 0x6fd7c158 and D2Game.dll 0x6fc91b00:
      // - storePage === 2 (bInvPage = 1) is the partner's trade offer grid (sent via S2C 0x9C action=0x04 with no ownerId header).
      // - storePage === 3 (bInvPage = 2) is the local player's self trade offer grid.
      // Also support explicit remote ownerId on S2C 0x9D packets.
      if (
        (item.ownerId !== undefined && selfId !== undefined && item.ownerId !== selfId) ||
        (item.storePage === 2 && (item.ownerId === undefined || item.ownerId === 0 || item.ownerId === selfId))
      ) {
        effectiveContainer = 'tradePartner'
      } else {
        effectiveContainer = 'tradeSelf'
      }
    }

    // Remote mercenary / non-local monster isolation (D2Client.dll 0x6FB36540 -> 0x6FB54E20):
    // Handle ALL containers (including malformed `loc=3` ground and `loc=6` socket on `0x9D`) here so
    // a remote merc NEVER touches local `merc`, `mercBySlot`, `cursor`, `equipment`, `ground`, `allById`, or `sockets`.
    if (isRemoteMercOwner) {
      if (effectiveContainer === 'merc' || effectiveContainer === 'equipment') {
        const mercId = item.ownerId!
        const prevRemote = this.removeRemoteMercItem(item.id, mercId, 0, false)
        const rawIdRemote =
          item.identified !== undefined
            ? Boolean(item.identified)
            : ((item.rawFlags ?? 0) & 0x10) !== 0
        const storedRemote: ItemData = {
          ...item,
          container: 'merc',
          identified: rawIdRemote,
          ...(rawIdRemote
            ? {
                flags: typeof item.flags === 'number' ? ((item.flags | 0x10) >>> 0) : (item.flags as any),
                rawFlags: (((item.rawFlags ?? 0) | 0x10) >>> 0),
              }
            : {
                flags: typeof item.flags === 'number' ? ((item.flags & ~0x10) >>> 0) : (item.flags as any),
                rawFlags: (((item.rawFlags ?? 0) & ~0x10) >>> 0),
              }),
        }
        const slot = getBodySlot(storedRemote) || (prevRemote ? getBodySlot(prevRemote) : 0)
        if (slot > 0) {
          let mercSlots = this.remoteEquipmentByMercId.get(mercId)
          if (!mercSlots) {
            mercSlots = new Map<number, ItemData>()
            this.remoteEquipmentByMercId.set(mercId, mercSlots)
          }
          if (action === 0x07) {
            const oppositeSlot = getOppositeHandSlot(slot)
            if (oppositeSlot > 0) {
              const oppItem = mercSlots.get(oppositeSlot)
              if (oppItem && oppItem.id !== storedRemote.id) {
                mercSlots.delete(oppositeSlot)
                this.releaseRemoteMercItemIndex(oppItem.id, mercId, true)
              }
            }
          }
          const prevInSlot = mercSlots.get(slot)
          if (prevInSlot && prevInSlot.id !== storedRemote.id) {
            const counterpartSlot = action === 0x17 ? getSwapCounterpartSlot(slot) : 0
            if (counterpartSlot > 0 && !mercSlots.has(counterpartSlot)) {
              const displaced: ItemData = {
                ...prevInSlot,
                bodyLoc: counterpartSlot,
                equippedSlot: counterpartSlot,
              }
              mercSlots.set(counterpartSlot, displaced)
              this.remoteEquipmentByMercItemId.set(displaced.id, { mercId, slot: counterpartSlot })
            } else {
              mercSlots.delete(slot)
              this.releaseRemoteMercItemIndex(prevInSlot.id, mercId, true)
            }
          }
          mercSlots.set(slot, storedRemote)
          this.remoteEquipmentByMercItemId.set(storedRemote.id, { mercId, slot })
          if (this.isHeldInLocalPlayerContainer(storedRemote.id)) {
            this.remoteMercShadowedIds.add(storedRemote.id)
          } else {
            this.remoteMercShadowedIds.delete(storedRemote.id)
          }
          const embedded = (storedRemote as { socketedItems?: readonly ItemData[] }).socketedItems
          if (Array.isArray(embedded) && embedded.length > 0) {
            this.remoteMercSockets.set(
              storedRemote.id,
              embedded.map((c) => ({ ...c, ownerType: 4, ownerId: storedRemote.id, location: 6, container: 'socket', inSocket: true })),
            )
          }
        } else {
          this.releaseRemoteMercItemIndex(storedRemote.id, mercId, true)
        }
      }
      return
    }

    // Remote / unassigned player with malformed `loc=3` ground or `loc=6` socket on owned packet:
    // never delete/overwrite local player containers or `sockets` (real socket children carry `ownerType === 4`).
    if (isRemoteOrUnassignedPlayer) {
      if (effectiveContainer === 'socket') {
        return
      }
      if (effectiveContainer === 'ground' && (item.opcode === 0x9d || this.isHeldInLocalPlayerContainer(item.id))) {
        return
      }
    }

    // Non-{player,merc} owners:
    // - Only `ownerType === 4` (item) may carry `socket` children (`0x9D 0x13`).
    // - Objects, missiles, tiles, or invalid owner types cannot mutate local private containers, `sockets`,
    //   or collide-delete local items via `ground`.
    if (isOtherNonPlayerOwner) {
      if (effectiveContainer === 'socket') {
        if (!isItemOwnerType) {
          return
        }
      } else if (effectiveContainer === 'ground') {
        if (item.opcode === 0x9d || this.isHeldInLocalPlayerContainer(item.id)) {
          return
        }
      } else if (effectiveContainer !== 'tradePartner') {
        return
      }
    }

    // Local mercenary: only `merc` equipment (and non-colliding non-0x9D `ground`) permitted;
    // never populate player private containers and never alias/steal a live player non-merc item ID.
    if (isLocalMercOwner) {
      if (effectiveContainer === 'merc') {
        if (this.isHeldInPlayerNonMercContainer(item.id)) {
          return
        }
      } else if (
        effectiveContainer !== 'ground' ||
        item.opcode === 0x9d ||
        this.isHeldInPlayerNonMercContainer(item.id)
      ) {
        return
      }
    }

    // Socket child placement (`0x9D 0x13`, `location === 6`):
    // Keep remote-merc children strictly in `remoteMercSockets` (including when parent ID shadows a local item),
    // keep remote-player colliding parents/children in `remotePlayerSockets` (never calling `removeItemById` on
    // a live local player item), and refuse to steal a live local item into a non-local/unknown parent.
    if (effectiveContainer === 'socket') {
      const parentId = item.ownerId ?? 0
      const isRemoteMercParent = this.remoteEquipmentByMercItemId.has(parentId)
      const isRemotePlayerParent = this.remoteEquipmentByItemId.has(parentId)
      const isLocalParent =
        this.isDirectlyInPlayerNonMercContainer(parentId) || this.hasMercItemId(parentId)
      const storedChild: ItemData = { ...item, container: 'socket', location: 6, inSocket: true }
      if (isRemoteMercParent && (!isLocalParent || this.remoteMercShadowedIds.has(parentId))) {
        const prev = this.remoteMercSockets.get(parentId) ?? []
        this.remoteMercSockets.set(parentId, [...prev.filter((x) => x.id !== storedChild.id), storedChild])
        return
      }
      if (isRemotePlayerParent && (!isLocalParent || this.remotePlayerShadowedIds.has(parentId))) {
        if (isLocalParent || this.isHeldInLocalPlayerContainer(storedChild.id)) {
          const prev = this.remotePlayerSockets.get(parentId) ?? []
          this.remotePlayerSockets.set(parentId, [...prev.filter((x) => x.id !== storedChild.id), storedChild])
        } else {
          const prev = this.sockets.get(parentId) ?? []
          this.sockets.set(parentId, [...prev.filter((x) => x.id !== storedChild.id), storedChild])
          this.allById.set(storedChild.id, storedChild)
          this.hudRevision++
        }
        return
      }
      if (!isLocalParent && this.isHeldInLocalPlayerContainer(storedChild.id)) {
        return
      }
    }

    // Protect live local player items (including socketed children) from colliding tradePartner / shop IDs.
    if (
      (effectiveContainer === 'tradePartner' || effectiveContainer === 'shop') &&
      this.isHeldInLocalPlayerContainer(item.id)
    ) {
      return
    }
    if (effectiveContainer === 'shop' && (item.storePage === 0 || options?.shopOpen === false)) {
      return
    }

    const isRemotePlayerPrivate =
      isRemoteOrUnassignedPlayer &&
      effectiveContainer !== 'tradePartner' &&
      effectiveContainer !== 'socket' &&
      effectiveContainer !== 'ground' &&
      effectiveContainer !== 'shop'

    let prevItem: ItemData | undefined
    if (isRemotePlayerPrivate) {
      prevItem = this.removeRemotePlayerItem(item.id, item.ownerId, 0, false)
    } else if (isLocalMercOwner && effectiveContainer === 'merc') {
      // Remove only from local merc slots (preserving socket children of same item and never stealing player gear).
      prevItem = this.removeLocalMercItem(item.id, 0, false)
    } else if (effectiveContainer === 'shop') {
      prevItem = this.shop.get(item.id)
      this.shop.delete(item.id)
    } else if (effectiveContainer === 'tradePartner') {
      prevItem = this.tradePartner.get(item.id)
      this.tradePartner.delete(item.id)
    } else {
      // Remove previous placement of this item ID before placing into target container
      prevItem = this.removeItemById(item.id)
    }

    const rawIdentified =
      item.identified !== undefined
        ? Boolean(item.identified)
        : typeof item.rawFlags === 'number'
          ? (item.rawFlags & 0x10) !== 0
          : typeof item.flags === 'number'
            ? (item.flags & 0x10) !== 0
            : effectiveContainer === 'equipment' || effectiveContainer === 'merc'
    const wasGambleShopItem =
      effectiveContainer !== 'shop' &&
      Boolean(
        prevItem?.container === 'shop' ||
          (prevItem as any)?.isGambleMystery === true ||
          (item as any).isGambleMystery === true ||
          (item as any).flags?.gamble === true,
      )
    const isIdentified = wasGambleShopItem ? true : rawIdentified
    const stored: ItemData = {
      ...item,
      container: effectiveContainer,
      identified: isIdentified,
      ...(effectiveContainer === 'shop' && !isIdentified
        ? { isGambleMystery: true }
        : wasGambleShopItem || isIdentified
          ? { isGambleMystery: false }
          : {}),
      ...(isIdentified
        ? {
            flags: typeof item.flags === 'number' ? ((item.flags | 0x10) >>> 0) : (item.flags as any),
            rawFlags: (((item.rawFlags ?? 0) | 0x10) >>> 0),
          }
        : {
            flags: typeof item.flags === 'number' ? ((item.flags & ~0x10) >>> 0) : (item.flags as any),
            rawFlags: (((item.rawFlags ?? 0) & ~0x10) >>> 0),
          }),
    }
    if (isRemotePlayerPrivate) {
      if (effectiveContainer === 'equipment') {
        const slot = getBodySlot(stored)
        if (slot > 0 && stored.ownerId) {
          let playerSlots = this.remoteEquipmentByPlayerId.get(stored.ownerId)
          if (!playerSlots) {
            playerSlots = new Map<number, ItemData>()
            this.remoteEquipmentByPlayerId.set(stored.ownerId, playerSlots)
          }
          // 0x07 IndirectlySwapBodyItem (D2Client.dll 0x6fb361a0, jump table 0x6fb36518: 4<->5, 11<->12):
          // Removes the incompatible item in the opposite hand slot before equipping `stored` into `slot`.
          if (action === 0x07) {
            const oppositeSlot = getOppositeHandSlot(slot)
            if (oppositeSlot > 0) {
              const oppItem = playerSlots.get(oppositeSlot)
              if (oppItem && oppItem.id !== stored.id) {
                playerSlots.delete(oppositeSlot)
                this.releaseRemotePlayerItemIndex(oppItem.id, stored.ownerId, true)
                this.deleteIfUnheld(oppItem.id)
              }
            }
          }
          const prevInSlot = playerSlots.get(slot)
          if (prevInSlot && prevInSlot.id !== stored.id) {
            const counterpartSlot = action === 0x17 ? getSwapCounterpartSlot(slot) : 0
            if (counterpartSlot > 0 && !playerSlots.has(counterpartSlot)) {
              const displaced: ItemData = {
                ...prevInSlot,
                bodyLoc: counterpartSlot,
                equippedSlot: counterpartSlot,
              }
              playerSlots.set(counterpartSlot, displaced)
              this.remoteEquipmentByItemId.set(displaced.id, {
                playerId: stored.ownerId,
                slot: counterpartSlot,
              })
              if (!this.isHeldInLocalPlayerContainer(displaced.id) && !this.ground.has(displaced.id)) {
                this.allById.set(displaced.id, displaced)
              }
            } else {
              playerSlots.delete(slot)
              this.releaseRemotePlayerItemIndex(prevInSlot.id, stored.ownerId, true)
              this.deleteIfUnheld(prevInSlot.id)
            }
          }
          playerSlots.set(slot, stored)
          this.remoteEquipmentByItemId.set(stored.id, { playerId: stored.ownerId, slot })
          if (this.isHeldInLocalPlayerContainer(stored.id)) {
            this.remotePlayerShadowedIds.add(stored.id)
          } else {
            this.remotePlayerShadowedIds.delete(stored.id)
            if (!this.ground.has(stored.id)) {
              this.allById.set(stored.id, stored)
            }
          }
        } else {
          this.releaseRemotePlayerItemIndex(stored.id, stored.ownerId, true)
        }
      } else {
        this.releaseRemotePlayerItemIndex(stored.id, stored.ownerId, true)
      }
      return
    }

    if (!(isLocalMercOwner && this.isHeldInPlayerNonMercContainer(stored.id))) {
      this.allById.set(stored.id, stored)
    }
    if (
      effectiveContainer === 'inventory' ||
      effectiveContainer === 'stash' ||
      effectiveContainer === 'cube' ||
      effectiveContainer === 'belt' ||
      effectiveContainer === 'equipment' ||
      effectiveContainer === 'cursor' ||
      effectiveContainer === 'tradeSelf' ||
      effectiveContainer === 'merc'
    ) {
      this.remoteMercShadowedIds.delete(stored.id)
      this.remotePlayerShadowedIds.delete(stored.id)
    }

    switch (effectiveContainer) {
      case 'ground':
        this.ground.set(stored.id, stored)
        break
      case 'cursor':
        if (isLocalPlayerOwner) {
          this.cursor = stored
        }
        break
      case 'inventory':
        this.inventory.set(stored.id, stored)
        break
      case 'stash':
        this.stash.set(stored.id, stored)
        break
      case 'cube':
        this.cube.set(stored.id, stored)
        break
      case 'equipment': {
        const slot = getBodySlot(stored)
        if (slot > 0) {
          // 0x07 IndirectlySwapBodyItem (D2Client.dll 0x6fb361a0, jump table 0x6fb36518: 4<->5, 11<->12):
          // For gpPlayerUnit only (0x6fb36311), clears weapon slot 4/5 and moves opposite-hand item to cursor.
          if (action === 0x07) {
            const oppositeSlot = getOppositeHandSlot(slot)
            if (oppositeSlot > 0) {
              const oppItem = this.equipmentBySlot.get(oppositeSlot)
              if (oppItem && oppItem.id !== stored.id) {
                this.equipmentBySlot.delete(oppositeSlot)
                this.equipment.delete(oppItem.id)
                if (oppositeSlot === 4) this.activeWeaponSlot4 = 0
                else if (oppositeSlot === 5) this.activeWeaponSlot5 = 0
                const cursorOppItem: ItemData = {
                  ...oppItem,
                  container: 'cursor',
                  location: 4,
                  bodyLoc: 0,
                  equippedSlot: 0,
                }
                this.cursor = cursorOppItem
                this.allById.set(oppItem.id, cursorOppItem)
              }
            }
          }
          const prevInSlot = this.equipmentBySlot.get(slot)
          if (prevInSlot && prevInSlot.id !== stored.id) {
            const counterpartSlot = action === 0x17 ? getSwapCounterpartSlot(slot) : 0
            if (counterpartSlot > 0 && !this.equipmentBySlot.has(counterpartSlot)) {
              const displaced: ItemData = {
                ...prevInSlot,
                bodyLoc: counterpartSlot,
                equippedSlot: counterpartSlot,
              }
              this.equipmentBySlot.set(counterpartSlot, displaced)
              this.equipment.set(displaced.id, displaced)
              this.allById.set(displaced.id, displaced)
              if (counterpartSlot === 4) {
                this.activeWeaponSlot4 = resolveWeaponClassEnum10332(displaced.code)
              } else if (counterpartSlot === 5) {
                this.activeWeaponSlot5 = resolveWeaponClassEnum10332(displaced.code)
              }
            } else if (action === 0x09 && !this.cursor) {
              this.equipment.delete(prevInSlot.id)
              const cursorPrevItem: ItemData = {
                ...prevInSlot,
                container: 'cursor',
                location: 4,
                bodyLoc: 0,
                equippedSlot: 0,
              }
              this.cursor = cursorPrevItem
              this.allById.set(prevInSlot.id, cursorPrevItem)
            } else {
              this.equipment.delete(prevInSlot.id)
              this.deleteIfUnheld(prevInSlot.id)
            }
          }
          this.equipmentBySlot.set(slot, stored)
          // D2Client.dll 0x6FB31B70 -> D2Common.#10332 (0x6FD72470): store weapon-class enum for slots 4/5,
          // and zero slot 4/5 when a weapon vacates it (e.g. 0x17 switching into empty slot 11/12, 0x6FB351A7/B4).
          const prevEqSlot = prevItem?.container === 'equipment' ? getBodySlot(prevItem) : 0
          if (prevEqSlot === 4 && slot !== 4 && !this.equipmentBySlot.has(4)) {
            this.activeWeaponSlot4 = 0
          } else if (prevEqSlot === 5 && slot !== 5 && !this.equipmentBySlot.has(5)) {
            this.activeWeaponSlot5 = 0
          }
          if (slot === 4) {
            this.activeWeaponSlot4 = resolveWeaponClassEnum10332(stored.code)
          } else if (slot === 5) {
            this.activeWeaponSlot5 = resolveWeaponClassEnum10332(stored.code)
          }
        }
        this.equipment.set(stored.id, stored)
        // D2Client.dll 0x6FB36720..0x6FB3673D: for gpPlayer 0x9D action 0x06, detach cursor when !(flags & 0x08).
        if (action === 0x06 && (numericFlags & 0x08) === 0 && this.cursor !== null) {
          const prevCursorId = this.cursor.id
          this.cursor = null
          this.deleteIfUnheld(prevCursorId)
        }
        break
      }
      case 'belt': {
        const bSlot = stored.gridX ?? stored.x ?? 0
        const prevInSlot = this.beltBySlot.get(bSlot)
        if (prevInSlot && prevInSlot.id !== stored.id) {
          this.belt.delete(prevInSlot.id)
          this.deleteIfUnheld(prevInSlot.id)
        }
        this.belt.set(stored.id, stored)
        this.beltBySlot.set(bSlot, stored)
        break
      }
      case 'merc': {
        // Local player's own mercenary (ownerId === selfMercId or ownerless).
        // D2Client.dll 0x6FB36311 (0x07), 0x6FB34437 (0x09), 0x6FB36540 (0x06): merc is NOT gpPlayerUnit,
        // so displaced merc items NEVER overwrite local `this.cursor` and always clean up socket children.
        const mSlot = getBodySlot(stored)
        if (mSlot > 0) {
          if (action === 0x07) {
            const oppositeSlot = getOppositeHandSlot(mSlot)
            if (oppositeSlot > 0) {
              const oppItem = this.mercBySlot.get(oppositeSlot)
              if (oppItem && oppItem.id !== stored.id) {
                this.mercBySlot.delete(oppositeSlot)
                this.merc.delete(oppItem.id)
                this.deleteIfUnheld(oppItem.id)
              }
            }
          }
          const prevInSlot = this.mercBySlot.get(mSlot)
          if (prevInSlot && prevInSlot.id !== stored.id) {
            this.merc.delete(prevInSlot.id)
            this.deleteIfUnheld(prevInSlot.id)
          }
          this.mercBySlot.set(mSlot, stored)
        }
        this.merc.set(stored.id, stored)
        break
      }
      case 'shop':
        this.shop.set(stored.id, stored)
        break
      case 'tradeSelf':
        this.tradeSelf.set(stored.id, stored)
        break
      case 'tradePartner':
        this.tradePartner.set(stored.id, stored)
        break
      case 'socket': {
        const parentId = stored.ownerId ?? 0
        const prev = this.sockets.get(parentId) ?? []
        this.sockets.set(parentId, [...prev.filter(x => x.id !== stored.id), stored])
        this.hudRevision++
        break
      }
      default:
        this.inventory.set(stored.id, stored)
        break
    }
    if (effectiveContainer !== 'socket') {
      this.syncEmbeddedSocketChildren(stored)
    }
  }

  /**
   * Drops every store unit. The server sends no RemoveFromShop after C2S 0x30
   * (capture 05-d2gs-vendor-open), so the client frees the store locally.
   */
  clearShop(): void {
    this.revision++
    for (const id of [...this.shop.keys()]) {
      this.shop.delete(id)
      this.deleteIfUnheld(id)
    }
    this.shop.clear()
  }

  /**
   * Drops every ground item unit when switching acts or unloading rooms.
   */
  clearGround(): void {
    this.revision++
    for (const id of [...this.ground.keys()]) {
      this.ground.delete(id)
      this.deleteIfUnheld(id)
    }
    this.ground.clear()
  }

  /**
   * Strips and frees all local player equipped (node-3) items (`equipment` and `equipmentBySlot`)
   * plus their socket children, preserving inventory/belt/stash/cube/cursor/merc containers
   * (`S2C 0x74 PlayerCorpseAssign`, `D2Client.dll 0x6fac9603..0x6fac96cd`).
   */
  clearEquipment(): number[] {
    const idsToDelete = new Set<number>()
    for (const id of this.equipment.keys()) {
      idsToDelete.add(id)
    }
    for (const item of this.equipmentBySlot.values()) {
      idsToDelete.add(item.id)
    }
    this.activeWeaponSlot4 = 0
    this.activeWeaponSlot5 = 0
    if (idsToDelete.size === 0 && this.equipment.size === 0 && this.equipmentBySlot.size === 0) {
      return []
    }
    this.revision++
    this.hudRevision++
    this.equipment.clear()
    this.equipmentBySlot.clear()
    const removed: number[] = []
    for (const id of idsToDelete) {
      removed.push(id)
      if (
        !this.isHeldInNonGroundContainer(id) &&
        !this.ground.has(id) &&
        !this.remoteEquipmentByItemId.has(id)
      ) {
        this.allById.delete(id)
        for (const childId of this.deleteSocketChildren(id)) {
          removed.push(childId)
        }
      }
    }
    return removed
  }

  /**
   * Strips and frees active inventory charms matching `D2Common.#11057` (`0x6fd787d0`),
   * called by `S2C 0x92 RemoveUnitItems` (`D2Client.dll 0x6fb5e230 -> 0x6fb34c60` for `nodePage === 1`):
   * charm item codes (`cm1`/`cm2`/`cm3`, `ItemType === 0x0D`) in inventory page 0,
   * not broken (`(flags & 0x100) === 0`), without flag `0x4000`, identified, and meeting level req.
   * Non-charm inventory items and inactive/unqualified charms remain untouched.
   */
  clearActiveInventoryCharms(playerLevel = 0, charClassCode?: CharacterClassCode | null): number[] {
    const removed: number[] = []
    for (const [id, item] of [...this.inventory.entries()]) {
      const code = (item.code ?? '').trim().toLowerCase()
      if (!CHARM_ITEM_CODES_113C.has(code)) continue
      const rawFlags =
        typeof item.rawFlags === 'number'
          ? item.rawFlags
          : typeof item.flags === 'number'
            ? item.flags
            : 0
      if ((rawFlags & 0x100) !== 0 || item.broken === true) continue
      if ((rawFlags & 0x4000) !== 0) continue
      if (item.identified === false) continue
      const reqLvl = resolveOnlineItemReqLevel(item, undefined, undefined, charClassCode ?? undefined)
      if (reqLvl > 0 && playerLevel < reqLvl) continue
      removed.push(id)
      this.inventory.delete(id)
      this.allById.delete(id)
      const socketChildren = this.sockets.get(id)
      if (socketChildren) {
        for (const child of socketChildren) {
          removed.push(child.id)
          this.allById.delete(child.id)
        }
        this.sockets.delete(id)
      }
    }
    if (removed.length > 0) {
      this.revision++
      this.hudRevision++
    }
    return removed
  }

  /**
   * Clears all equipped mercenary items (`merc` and `mercBySlot`) and their
   * associated `allById` and `sockets` entries when replacing a mercenary
   * (`C2S 0x36 MercHire` / `S2C 0x81 AssignMerc`, Issue #994) or on `S2C 0x92 RemoveUnitItems`.
   * Returns all removed item IDs (including socketed children).
   */
  clearMerc(): number[] {
    const idsToDelete = new Set<number>()
    for (const id of this.merc.keys()) {
      idsToDelete.add(id)
    }
    for (const item of this.mercBySlot.values()) {
      idsToDelete.add(item.id)
    }
    if (idsToDelete.size === 0 && this.merc.size === 0 && this.mercBySlot.size === 0) {
      return []
    }
    this.revision++
    this.hudRevision++
    this.merc.clear()
    this.mercBySlot.clear()
    const removed: number[] = []
    for (const id of idsToDelete) {
      removed.push(id)
      if (
        !this.isHeldInNonGroundContainer(id) &&
        !this.ground.has(id) &&
        !this.remoteEquipmentByItemId.has(id)
      ) {
        this.allById.delete(id)
        for (const childId of this.deleteSocketChildren(id)) {
          removed.push(childId)
        }
      }
    }
    return removed
  }

  /**
   * Clears both trade grids (`tradeSelf` and `tradePartner`) on `0x77` cancel/done.
   */
  clearTrade(): void {
    this.revision++
    for (const id of [...this.tradeSelf.keys()]) {
      this.tradeSelf.delete(id)
      this.deleteIfUnheld(id)
    }
    for (const id of [...this.tradePartner.keys()]) {
      this.tradePartner.delete(id)
      this.deleteIfUnheld(id)
    }
    this.tradeSelf.clear()
    this.tradePartner.clear()
  }

  clear(): void {
    this.revision++
    this.inventory.clear()
    this.equipment.clear()
    this.equipmentBySlot.clear()
    this.remoteEquipmentByPlayerId.clear()
    this.remoteEquipmentByItemId.clear()
    this.remoteEquipmentByMercId.clear()
    this.remoteEquipmentByMercItemId.clear()
    this.remoteMercSockets.clear()
    this.remotePlayerSockets.clear()
    this.remoteMercShadowedIds.clear()
    this.remotePlayerShadowedIds.clear()
    this._selfMercId = 0
    this.belt.clear()
    this.beltBySlot.clear()
    this.stash.clear()
    this.cube.clear()
    this.cursor = null
    this.tradeSelf.clear()
    this.tradePartner.clear()
    this.merc.clear()
    this.mercBySlot.clear()
    this.shop.clear()
    this.ground.clear()
    this.sockets.clear()
    this.allById.clear()
    this.activeWeaponSlot4 = 0
    this.activeWeaponSlot5 = 0
  }
}
