import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { saveAccount } from '@/services/storage'
import { toast } from 'sonner'

export const DISCORD_UNLINK_LIMIT = 2

export default function DiscordUnlinkLimit({ account }) {
  const used = Number.isFinite(Number(account?.discordUnlinksUsed))
    ? Number(account.discordUnlinksUsed)
    : 0
  const left = Math.max(0, DISCORD_UNLINK_LIMIT - used)
  const [busy, setBusy] = useState(false)

  const persist = async (nextUsed, okMessage) => {
    setBusy(true)
    try {
      await saveAccount({ ...account, discordUnlinksUsed: nextUsed })
      toast.success(okMessage)
    } catch (err) {
      console.error(err)
      toast.error('No se pudo guardar el límite')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mt-3 flex items-center justify-between gap-2 rounded border px-3 py-2">
      <div className="text-sm">
        <span className="text-muted-foreground">Unlink Discord:</span>{' '}
        <span className="font-mono">
          {left}/{DISCORD_UNLINK_LIMIT}
        </span>
      </div>
      <div className="flex items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy || left <= 0}
          onClick={() =>
            persist(Math.min(DISCORD_UNLINK_LIMIT, used + 1), 'Unlink de Discord registrado')
          }
        >
          Unlink
        </Button>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          disabled={busy || used === 0}
          onClick={() => persist(0, 'Límite de unlink restablecido')}
        >
          Resetear límite
        </Button>
      </div>
    </div>
  )
}
