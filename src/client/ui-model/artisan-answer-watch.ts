import type { ClientWorld } from '../world/client-world.ts'

const RED_TEXT = 1
const ARTISAN_ANSWER_MS = 3000

export function watchArtisanAnswer(model: { world: ClientWorld }, npcId: number, itemId: number, artisan: string | undefined): void {
  if (artisan === undefined) return
  setTimeout(() => {
    if (model.world.awaitingArtisanConfirmNpcId === npcId && model.world.containers.cursor?.id === itemId) model.world.addLocalSystemMessage(`${artisan} didn't answer. Stand next to ${artisan} and try again.`, RED_TEXT)
  }, ARTISAN_ANSWER_MS)
}
