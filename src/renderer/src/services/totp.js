const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

export function normalizeSecret(secret = '') {
  return String(secret).replace(/[\s-]/g, '').toUpperCase()
}

function base32Decode(secret) {
  const clean = normalizeSecret(secret).replace(/=+$/g, '')
  if (!clean) return null
  let bits = ''
  for (const char of clean) {
    const value = ALPHABET.indexOf(char)
    if (value === -1) return null
    bits += value.toString(2).padStart(5, '0')
  }
  const bytes = []
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    bytes.push(parseInt(bits.slice(i, i + 8), 2))
  }
  if (!bytes.length) return null
  return new Uint8Array(bytes)
}

export function secondsRemaining(period = 30, timestamp = Date.now()) {
  const elapsed = Math.floor(timestamp / 1000) % period
  return period - elapsed
}

export async function generateTotp(secret, { period = 30, digits = 6, timestamp = Date.now() } = {}) {
  const keyBytes = base32Decode(secret)
  if (!keyBytes) return ''
  const counter = Math.floor(timestamp / 1000 / period)
  const buffer = new ArrayBuffer(8)
  const view = new DataView(buffer)
  view.setUint32(0, Math.floor(counter / 0x100000000))
  view.setUint32(4, counter >>> 0)
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign'])
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, buffer))
  const offset = signature[signature.length - 1] & 0x0f
  const binary =
    ((signature[offset] & 0x7f) << 24) |
    (signature[offset + 1] << 16) |
    (signature[offset + 2] << 8) |
    signature[offset + 3]
  return (binary % 10 ** digits).toString().padStart(digits, '0')
}
