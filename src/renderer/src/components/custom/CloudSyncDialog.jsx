import { useEffect, useState } from 'react'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Spinner } from '@/components/ui/spinner'
import { toast } from 'sonner'
import { Cloud } from 'lucide-react'

const INTERVAL_OPTIONS = [
  { value: '0', label: 'Manual (sin auto-sync)' },
  { value: '60000', label: 'Cada 1 minuto' },
  { value: '300000', label: 'Cada 5 minutos' },
  { value: '900000', label: 'Cada 15 minutos' },
  { value: '1800000', label: 'Cada 30 minutos' },
  { value: '3600000', label: 'Cada 1 hora' }
]

export default function CloudSyncDialog({ open, onOpenChange }) {
  const [mongoUrl, setMongoUrl] = useState('')
  const [intervalMs, setIntervalMs] = useState('0')
  const [busy, setBusy] = useState(false)
  const [saving, setSaving] = useState(false)
  const [lastSyncedAt, setLastSyncedAt] = useState(null)

  useEffect(() => {
    if (!open) return
    ;(async () => {
      try {
        const res = await window.api.cloud.getConfig()
        setMongoUrl(res?.mongoUrl || '')
        setIntervalMs(String(res?.intervalMs ?? 0))
        setLastSyncedAt(res?.lastSyncedAt || null)
      } catch (err) {
        console.error('cloud.getConfig error:', err)
      }
    })()
  }, [open])

  useEffect(() => {
    const unsub = window.api.cloud.onSynced?.((payload) => {
      if (payload?.lastSyncedAt) setLastSyncedAt(payload.lastSyncedAt)
    })
    return () => unsub?.()
  }, [])

  const persistConfig = async (nextUrl = mongoUrl, nextInterval = intervalMs) => {
    const url = String(nextUrl || '').trim()
    if (!url) return false
    const interval = Number(nextInterval)
    setSaving(true)
    try {
      const res = await window.api.cloud.saveConfig({
        mongoUrl: url,
        intervalMs: Number.isFinite(interval) ? interval : 0
      })
      setMongoUrl(res?.mongoUrl || url)
      setIntervalMs(String(res?.intervalMs ?? 0))
      setLastSyncedAt(res?.lastSyncedAt ?? lastSyncedAt)
      return true
    } catch (err) {
      console.error('cloud.saveConfig error:', err)
      toast.error('No se pudo guardar la configuración')
      return false
    } finally {
      setSaving(false)
    }
  }

  const handleIntervalChange = async (value) => {
    setIntervalMs(value)
    const ok = await persistConfig(mongoUrl, value)
    if (ok) {
      toast.success(
        value === '0'
          ? 'Auto-sync desactivado. URL guardada.'
          : 'Intervalo y URL guardados.'
      )
    }
  }

  const handleSaveUrl = async () => {
    const url = mongoUrl.trim()
    if (!url) {
      toast.error('Introduce la URL de MongoDB')
      return
    }
    const ok = await persistConfig(url, intervalMs)
    if (ok) toast.success('URL de MongoDB guardada')
  }

  const handleSync = async () => {
    const url = mongoUrl.trim()
    if (!url) {
      toast.error('Introduce la URL de MongoDB')
      return
    }
    setBusy(true)
    try {
      await persistConfig(url, intervalMs)
      const res = await window.api.cloud.sync(url)
      if (res?.ok) {
        setLastSyncedAt(res.lastSyncedAt || Date.now())
        if (res.appliedRemote) {
          toast.success('Datos actualizados desde el otro equipo. La sesión sigue abierta.')
          onOpenChange(false)
        } else if (res.emptyLocalAndRemote || res.warning) {
          toast.message(res.warning || 'No hay perfiles en cloud todavía.')
        } else if (res.snapshotNew) {
          toast.success(
            `Nuevo snapshot (${res.snapshotId}): ${res.size ?? 0} bytes`
          )
        } else {
          toast.success(
            `Actualizado snapshot del día (${res.snapshotId || 'config'}): ${res.size ?? 0} bytes`
          )
        }
      } else {
        toast.error(res?.error || 'No se pudo sincronizar')
      }
    } catch (err) {
      console.error('cloud.sync error:', err)
      toast.error(err?.message || 'Error al sincronizar')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Cloud className="size-5" />
            Cloud
          </DialogTitle>
          <DialogDescription>
            Copia exacta de C:\AccountManager\config. Dentro de 24h actualiza el mismo snapshot; cada 24h crea uno nuevo (historial).
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div className="space-y-2">
            <Label htmlFor="mongo-url">URL de MongoDB</Label>
            <Input
              id="mongo-url"
              type="text"
              placeholder="mongodb://usuario:clave@host:27017/accountmanager"
              value={mongoUrl}
              onChange={(e) => setMongoUrl(e.target.value)}
              onBlur={() => {
                if (mongoUrl.trim()) persistConfig(mongoUrl, intervalMs)
              }}
              disabled={busy || saving}
              autoComplete="off"
              spellCheck={false}
            />
          </div>

          <div className="space-y-2">
            <Label>Intervalo de auto-sync</Label>
            <Select
              value={intervalMs}
              onValueChange={handleIntervalChange}
              disabled={busy || saving}
            >
              <SelectTrigger className="w-full">
                <SelectValue placeholder="Elige un intervalo" />
              </SelectTrigger>
              <SelectContent>
                {INTERVAL_OPTIONS.map((opt) => (
                  <SelectItem key={opt.value} value={opt.value}>
                    {opt.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {lastSyncedAt ? (
            <p className="text-xs text-muted-foreground">
              Última sync: {new Date(lastSyncedAt).toLocaleString()}
            </p>
          ) : null}
        </div>

        <DialogFooter>
          <Button
            variant="outline"
            onClick={handleSaveUrl}
            disabled={busy || saving || !mongoUrl.trim()}
          >
            {saving ? <Spinner className="size-4" /> : null}
            Guardar URL
          </Button>
          <Button onClick={handleSync} disabled={busy || saving || !mongoUrl.trim()}>
            {busy ? <Spinner className="size-4" /> : null}
            Sync
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
