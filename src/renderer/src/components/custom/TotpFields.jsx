import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { CheckIcon, CopyIcon } from 'lucide-react'
import { toast } from 'sonner'
import { generateTotp, secondsRemaining } from '@/services/totp'

export function TotpCode({ secret, compact = false }) {
  const [code, setCode] = useState('')
  const [left, setLeft] = useState(30)
  const [copied, setCopied] = useState(false)
  const [invalid, setInvalid] = useState(false)

  useEffect(() => {
    let alive = true
    const tick = async () => {
      const next = await generateTotp(secret)
      if (!alive) return
      setInvalid(!next)
      setCode(next)
      setLeft(secondsRemaining())
    }
    tick()
    const id = setInterval(tick, 1000)
    return () => {
      alive = false
      clearInterval(id)
    }
  }, [secret])

  const onCopy = async () => {
    if (!code) return
    try {
      await navigator.clipboard.writeText(code)
      setCopied(true)
      toast.success('Código 2FA copiado')
      setTimeout(() => setCopied(false), 1200)
    } catch {
      toast.error('No se pudo copiar el código')
    }
  }

  const formatted = code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code || '------'

  return (
    <div className="flex items-center justify-between gap-2">
      <div className="text-sm flex items-center gap-2 min-w-0">
        {!compact && <span className="text-muted-foreground">Código 2FA:</span>}
        <span className="font-mono tracking-widest">{invalid ? 'secreto inválido' : formatted}</span>
        {!invalid && <span className="text-xs text-muted-foreground tabular-nums">{left}s</span>}
      </div>
      <Button type="button" variant="outline" size="sm" onClick={onCopy} disabled={!code} title="Copiar código">
        {copied ? <CheckIcon className="size-4 text-green-600" /> : <CopyIcon className="size-4" />}
      </Button>
    </div>
  )
}

export function TotpCopyButton({ secret }) {
  const [copied, setCopied] = useState(false)
  if (!secret) return <span className="text-muted-foreground text-xs">none</span>

  const onCopy = async () => {
    const code = await generateTotp(secret)
    if (!code) {
      toast.error('Secreto 2FA inválido')
      return
    }
    try {
      await navigator.clipboard.writeText(code)
      setCopied(true)
      toast.success('Código 2FA copiado')
      setTimeout(() => setCopied(false), 1200)
    } catch {
      toast.error('No se pudo copiar el código')
    }
  }

  return (
    <Button type="button" variant="outline" className="h-8 w-8 p-0" title="Copiar código 2FA" onClick={onCopy}>
      {copied ? <CheckIcon className="size-4 text-green-600" /> : <CopyIcon className="size-4" />}
    </Button>
  )
}

export function TwoFactorFields({ form, id = 'totp-enabled' }) {
  const enabled = !!form.watch('totpEnabled')
  const secret = (form.watch('totpSecret') || '').trim()

  return (
    <div className="grid gap-2">
      <div className="flex items-center justify-between gap-3">
        <Label htmlFor={id}>Esta cuenta tiene 2FA</Label>
        <Switch
          id={id}
          checked={enabled}
          onCheckedChange={(value) => form.setValue('totpEnabled', !!value, { shouldDirty: true })}
        />
      </div>
      {enabled && (
        <>
          <Input
            placeholder="Secreto Base32"
            autoComplete="off"
            spellCheck={false}
            {...form.register('totpSecret')}
          />
          <div className="text-xs text-muted-foreground">
            Pega el secreto que muestra el servicio al activar el autenticador.
          </div>
          {secret && <TotpCode secret={secret} compact />}
        </>
      )}
    </div>
  )
}
