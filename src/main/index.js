import { app, shell, BrowserWindow, ipcMain, dialog, Tray, Menu } from 'electron'
import { join } from 'path'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import icon from '../../resources/icon.png?asset'
import fs from 'fs'
import crypto from 'crypto'
import http from 'http'
import url from 'url'
import { MongoClient } from 'mongodb'

// Global variables
let mainWindow = null
let tray = null
let httpServer = null
let cloudAutoSyncTimer = null
let cloudSyncInProgress = false
const HTTP_PORT = 8765

// Extension state
let extensionConnections = new Set()
let lastExtensionActivity = null
let extensionStats = {
  totalConnections: 0,
  activeConnections: 0,
  lastConnection: null,
  formsDetected: 0,
  formsFilled: 0
}

function createWindow() {
  // Create the browser window.
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 810,
    show: false,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    frame: false,
    autoHideMenuBar: true,
    ...(process.platform === 'linux' ? { icon } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false
    }
  })

  mainWindow.on('ready-to-show', () => {
    mainWindow.show()
  })

  // Prevent window from closing, hide it instead
  mainWindow.on('close', (event) => {
    if (!app.isQuiting) {
      event.preventDefault()
      mainWindow.hide()
    }
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' }
  })

  // Check for updates
  if (!is.dev) {
    autoUpdater.checkForUpdates()
  }

  // Update Events
  autoUpdater.on('checking-for-update', () => {
    mainWindow.webContents.send('update:status', { status: 'checking' })
  })

  autoUpdater.on('update-available', (info) => {
    mainWindow.webContents.send('update:status', { status: 'available', info })
    // Optionally auto download:
    // autoUpdater.downloadUpdate()
  })

  autoUpdater.on('update-not-available', (info) => {
    mainWindow.webContents.send('update:status', { status: 'not-available', info })
  })

  autoUpdater.on('error', (err) => {
    mainWindow.webContents.send('update:status', { status: 'error', error: err.message })
  })

  autoUpdater.on('download-progress', (progressObj) => {
    mainWindow.webContents.send('update:status', { status: 'downloading', progress: progressObj })
  })

  autoUpdater.on('update-downloaded', (info) => {
    mainWindow.webContents.send('update:status', { status: 'downloaded', info })
    // Ask user or auto install?
    //autoUpdater.quitAndInstall() 
  })

  // HMR for renderer base on electron-vite cli.
  // Load the remote URL for development or the local html file for production.
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

function createTray() {
  // Create tray with app icon
  tray = new Tray(icon)
  
  // Create context menu
  const contextMenu = Menu.buildFromTemplate([
    {
      label: 'Open',
      click: () => {
        if (mainWindow) {
          mainWindow.show()
          mainWindow.focus()
        }
      }
    },
    {
      label: 'Close',
      click: () => {
        app.isQuiting = true
        app.quit()
      }
    }
  ])
  
  // Configure tray
  tray.setToolTip('Account Manager')
  tray.setContextMenu(contextMenu)
  
  // Double click to show/hide window
  tray.on('double-click', () => {
    if (mainWindow) {
      if (mainWindow.isVisible()) {
        mainWindow.hide()
      } else {
        mainWindow.show()
        mainWindow.focus()
      }
    }
  })
}

// Create HTTP server for Chrome extension communication
function createHttpServer() {
  httpServer = http.createServer((req, res) => {
    // Configure CORS to allow requests from extension
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
    res.setHeader('Content-Type', 'application/json')

    // Handle preflight requests
    if (req.method === 'OPTIONS') {
      res.writeHead(200)
      res.end()
      return
    }

    // Track extension activity
    const clientId = req.headers['x-client-id'] || `${req.connection.remoteAddress}-${Date.now()}`
    lastExtensionActivity = new Date()
    
    if (!extensionConnections.has(clientId)) {
      extensionConnections.add(clientId)
      extensionStats.totalConnections++
      extensionStats.lastConnection = new Date()
    }
    extensionStats.activeConnections = extensionConnections.size

    const parsedUrl = url.parse(req.url, true)
    const pathname = parsedUrl.pathname

    try {
      if (req.method === 'GET' && pathname === '/status') {
        // Endpoint to check app status
        res.writeHead(200)
        res.end(JSON.stringify({
          success: true,
          status: 'running',
          version: app.getVersion(),
          vaultLocked: !currentProfile || !vaultKeys.has(currentProfile),
          extensionConnected: true,
          timestamp: new Date().toISOString()
        }))

      } else if (req.method === 'POST' && pathname === '/form-data') {
        // Endpoint to get form data
        let body = ''
        req.on('data', chunk => {
          body += chunk.toString()
        })
        
        req.on('end', async () => {
          try {
            const requestData = JSON.parse(body)
            console.log(`[Extension] Request: /form-data (Status: ${!currentProfile || !vaultKeys.has(currentProfile) ? 'LOCKED' : 'UNLOCKED'})`)
            const formData = await getFormDataForExtension(requestData)
            
            res.writeHead(200)
            res.end(JSON.stringify({
              success: true,
              data: formData
            }))
          } catch (error) {
            console.error('Error processing form data:', error)
            res.writeHead(500)
            res.end(JSON.stringify({
              success: false,
              error: error.message
            }))
          }
        })

      } else if (req.method === 'POST' && pathname === '/save-form') {
        // Endpoint to save form data
        let body = ''
        req.on('data', chunk => {
          body += chunk.toString()
        })
        
        req.on('end', async () => {
          try {
            const requestData = JSON.parse(body)
            await saveFormDataFromExtension(requestData)
            
            res.writeHead(200)
            res.end(JSON.stringify({
              success: true,
              message: 'Data saved successfully'
            }))
          } catch (error) {
            console.error('Error saving form data:', error)
            res.writeHead(500)
            res.end(JSON.stringify({
              success: false,
              error: error.message
            }))
          }
        })

      } else if (req.method === 'POST' && pathname === '/save-password-settings') {
        // Endpoint to save password settings from extension
        let body = ''
        req.on('data', chunk => {
          body += chunk.toString()
        })
        
        req.on('end', async () => {
          try {
            const settings = JSON.parse(body)
            setData('passwordSettings', settings)
            
            // Notify app renderer that settings changed
            if (mainWindow) {
              mainWindow.webContents.send('storage:updated', { key: 'passwordSettings' })
            }
            
            res.writeHead(200)
            res.end(JSON.stringify({
              success: true,
              message: 'Password settings saved'
            }))
          } catch (error) {
            console.error('Error saving password settings:', error)
            res.writeHead(500)
            res.end(JSON.stringify({
              success: false,
              error: error.message
            }))
          }
        })

      } else if (req.method === 'POST' && pathname === '/show-app') {
        // Endpoint to show the app
        if (mainWindow) {
          if (mainWindow.isMinimized()) mainWindow.restore()
          mainWindow.show()
          mainWindow.focus()
          mainWindow.setAlwaysOnTop(true)
          mainWindow.setAlwaysOnTop(false)
        }
        
        res.writeHead(200)
        res.end(JSON.stringify({
          success: true,
          message: 'Application shown'
        }))

      } else {
        // Endpoint not found
        res.writeHead(404)
        res.end(JSON.stringify({
          success: false,
          error: 'Endpoint not found'
        }))
      }
    } catch (error) {
      console.error('HTTP Server Error:', error)
      res.writeHead(500)
      res.end(JSON.stringify({
        success: false,
        error: 'Internal server error'
      }))
    }
  })

  httpServer.listen(HTTP_PORT, 'localhost', () => {
    console.log(`HTTP Extension Server running at http://localhost:${HTTP_PORT}`)
  })

  httpServer.on('error', (error) => {
    console.error('HTTP Server Error:', error)
  })
}

// Function to get form data for extension
async function getFormDataForExtension(requestData) {
  // Check if vault is unlocked
  if (!currentProfile || !vaultKeys.has(currentProfile)) {
    throw new Error('Vault locked. Please unlock the application first.')
  }

  // Get current profile data
  const profileData = {
    personal: {},
    email: {},
    address: {}
  }

  try {
    const autoFormData = getData('autoFormData') || {}
    console.log('Extension requesting data. Found autoFormData:', autoFormData)
    
    // Get email data
    profileData.emails = autoFormData.email || []
    
    // Get other data if needed
    profileData.addresses = autoFormData.address || []
    profileData.personal = autoFormData.personal?.[0] || {}
    profileData.creditCards = autoFormData.creditCard || []
    profileData.passwordSettings = getData('passwordSettings') || {}
    profileData.usernameSettings = getData('usernameSettings') || {}

    // Add accounts and projects for search
    try {
      const projects = getData('projects') || []
      const accounts = getData('accounts') || []
      
      // Map project names for easier search display
      const projectMap = projects.reduce((acc, p) => {
        acc[p.id] = p.name
        return acc
      }, {})

      profileData.searchData = accounts
        .filter(a => !a.deletedAt)
        .map(a => ({
          ...a,
          projectName: projectMap[a.projectId] || 'Unknown Project'
        }))
    } catch (e) {
      console.error('Error attaching accounts to extension data:', e)
      profileData.searchData = []
    }

    return profileData
  } catch (error) {
    console.error('Error getting data for extension:', error)
    throw new Error('Error retrieving profile data')
  }
}

// Function to save form data from extension
async function saveFormDataFromExtension(requestData) {
  // Check if vault is unlocked
  if (!currentProfile || !vaultKeys.has(currentProfile)) {
    throw new Error('Vault locked. Please unlock the application first.')
  }

  try {
    const { formData, url, formType } = requestData

    // Save based on detected form type
    if (formType === 'email' && formData.email) {
      const existingEmails = getData('autoform_email') || []
      const newEmail = {
        id: Date.now().toString(),
        name: formData.name || 'Profile from extension',
        email: formData.email
      }
      
      // Check if email already exists
      const emailExists = existingEmails.some(e => e.email === newEmail.email)
      if (!emailExists) {
        existingEmails.push(newEmail)
        setData('autoform_email', existingEmails)
      }
    }

    if (formType === 'address' && (formData.street || formData.city)) {
      const existingAddresses = getData('autoform_address') || []
      const newAddress = {
        id: Date.now().toString(),
        name: 'Address from extension',
        street: formData.street || '',
        city: formData.city || '',
        state: formData.state || '',
        zipCode: formData.zipCode || '',
        country: formData.country || ''
      }
      
      existingAddresses.push(newAddress)
      setData('autoform_address', existingAddresses)
    }

    if (formType === 'personal' && (formData.name || formData.firstName)) {
      const existingPersonal = getData('autoform_personal') || {}
      const updatedPersonal = {
        ...existingPersonal,
        name: formData.name || existingPersonal.name,
        firstName: formData.firstName || existingPersonal.firstName,
        lastName: formData.lastName || existingPersonal.lastName,
        phone: formData.phone || existingPersonal.phone
      }
      
      setData('autoform_personal', updatedPersonal)
    }

    console.log('Data saved from extension:', { formType, url })
  } catch (error) {
    console.error('Error saving data from extension:', error)
    throw new Error('Error saving form data')
  }
}

const gotTheLock = app.requestSingleInstanceLock()

if (!gotTheLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    // Someone tried to run a second instance, we should focus our window.
    if (mainWindow) {
      if (!mainWindow.isVisible()) {
        mainWindow.show()
      }
      if (mainWindow.isMinimized()) {
        mainWindow.restore()
      }
      mainWindow.focus()
    }
  })
}

// This method will be called when Electron has finished
// initialization and is ready to create browser windows.
// Some APIs can only be used after this event occurs.
app.whenReady().then(() => {
  // Set app user model id for windows
  electronApp.setAppUserModelId('com.electron')

  // Default open or close DevTools by F12 in development
  // and ignore CommandOrControl + R in production.
  // see https://github.com/alex8088/electron-toolkit/tree/master/packages/utils
  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  // IPC test
  ipcMain.on('ping', () => console.log('pong'))

  createWindow()
  createTray()
  createHttpServer()
  startCloudAutoSync()

  // Configure auto start in production
  if (!is.dev) {
    app.setLoginItemSettings({
      openAtLogin: true,
      path: app.getPath('exe')
    })
  }

  app.on('activate', function () {
    // On macOS it's common to re-create a window in the app when the
    // dock icon is clicked and there are no other windows open.
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

// Do not quit when all windows are closed
// The app will effectively run in tray
app.on('window-all-closed', () => {
  // Do nothing, keep app running in tray
  // Only quit if quit is explicitly called
})

// Clean up tray before quitting
app.on('before-quit', () => {
  app.isQuiting = true
  stopCloudAutoSync()
  if (tray) {
    tray.destroy()
  }
  if (httpServer) {
    httpServer.close()
  }
})

// In this file you can include the rest of your app's specific main process
// code. You can also put them in separate files and require them here.
import path from 'path'
import { autoUpdater } from 'electron-updater'
import Database from 'better-sqlite3'

autoUpdater.autoDownload = false
autoUpdater.autoInstallOnAppQuit = true

const dbFolder = 'C:/AccountManager'
// ensure folders exist
try {
  fs.mkdirSync(dbFolder, { recursive: true })
} catch {}
const dbPath = path.join(dbFolder, 'config')
let db = new Database(dbPath)

try {
  db.exec(`
  CREATE TABLE IF NOT EXISTS app_storage (
    key TEXT PRIMARY KEY,
    value TEXT
  )
`)
} catch (error) {}

function reopenDatabase() {
  try {
    db?.close()
  } catch {}
  db = new Database(dbPath)
  try {
    db.exec(`
  CREATE TABLE IF NOT EXISTS app_storage (
    key TEXT PRIMARY KEY,
    value TEXT
  )
`)
  } catch {}
}

// Vault state (in-memory)
let vaultKeys = new Map() // profileId -> Buffer
let currentProfile = 'default' // string id

function getCurrentProfile() {
  try {
    const row = db
      .prepare(`SELECT value FROM app_storage WHERE key = 'vault_current_profile'`)
      .get()
    const id = row ? JSON.parse(row.value) : null
    return typeof id === 'string' && id.length > 0 ? id : 'default'
  } catch {
    return 'default'
  }
}

function setCurrentProfile(id) {
  currentProfile = id || 'default'
  db.prepare(
    `
    INSERT INTO app_storage (key, value)
    VALUES ('vault_current_profile', ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `
  ).run(JSON.stringify(currentProfile))
  // Notify renderer that current profile changed
  BrowserWindow.getAllWindows().forEach((win) =>
    win.webContents.send('storage:updated', { key: 'vault_current_profile' })
  )
}

currentProfile = getCurrentProfile()

function isEncryptedEnvelope(obj) {
  return obj && typeof obj === 'object' && obj.__enc__ === true && obj.alg === 'aes-256-gcm'
}

function deriveKey(password, saltB64) {
  const salt = Buffer.from(saltB64, 'base64')
  return crypto.scryptSync(password, salt, 32)
}

function encryptText(plainText, key) {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const enc = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return {
    __enc__: true,
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    data: enc.toString('base64'),
    tag: tag.toString('base64')
  }
}

function decryptText(envelope, key) {
  const iv = Buffer.from(envelope.iv, 'base64')
  const tag = Buffer.from(envelope.tag, 'base64')
  const data = Buffer.from(envelope.data, 'base64')
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  const dec = Buffer.concat([decipher.update(data), decipher.final()])
  return dec.toString('utf8')
}

function isReservedKey(key) {
  return (
    key === 'vault_meta' ||
    key.startsWith('vault_meta:') ||
    key === 'vault_profiles' ||
    key === 'vault_current_profile' ||
    key === 'vault_stats'
  )
}

const CLOUD_FULL_DOC_ID = 'accountmanager_config_file'
const CLOUD_SNAPSHOT_MS = 24 * 60 * 60 * 1000
const CLOUD_SNAPSHOT_KEEP = 60
const CLOUD_INTERVAL_OPTIONS = new Set([0, 60000, 300000, 900000, 1800000, 3600000])
const CLOUD_MAX_FILE_BYTES = 15 * 1024 * 1024
const cloudConfigPath = path.join(dbFolder, 'cloud.json')

function defaultCloudConfig() {
  return { mongoUrl: '', lastSyncedAt: null, intervalMs: 0 }
}

function migrateCloudConfigFromDb() {
  try {
    const urlRow = db.prepare(`SELECT value FROM app_storage WHERE key = 'cloud_mongo_url'`).get()
    const syncRow = db
      .prepare(`SELECT value FROM app_storage WHERE key = 'cloud_last_synced_at'`)
      .get()
    const intervalRow = db
      .prepare(`SELECT value FROM app_storage WHERE key = 'cloud_sync_interval'`)
      .get()
    if (!urlRow && !syncRow && !intervalRow) return null

    let intervalMs = 0
    if (intervalRow) {
      try {
        const parsed = JSON.parse(intervalRow.value)
        intervalMs = CLOUD_INTERVAL_OPTIONS.has(parsed) ? parsed : 0
      } catch {}
    }

    const migrated = {
      mongoUrl: urlRow ? JSON.parse(urlRow.value) : '',
      lastSyncedAt: syncRow ? JSON.parse(syncRow.value) : null,
      intervalMs
    }

    db.prepare(
      `DELETE FROM app_storage WHERE key IN ('cloud_mongo_url', 'cloud_last_synced_at', 'cloud_sync_interval')`
    ).run()

    return migrated
  } catch {
    return null
  }
}

function readCloudConfigFile(filePath) {
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  const intervalMs = CLOUD_INTERVAL_OPTIONS.has(Number(parsed?.intervalMs))
    ? Number(parsed.intervalMs)
    : 0
  return {
    mongoUrl: typeof parsed?.mongoUrl === 'string' ? parsed.mongoUrl.trim() : '',
    lastSyncedAt: parsed?.lastSyncedAt ?? null,
    intervalMs
  }
}

function getCloudConfig() {
  const candidates = [cloudConfigPath, `${cloudConfigPath}.bak`]
  for (const filePath of candidates) {
    try {
      if (!fs.existsSync(filePath)) continue
      const config = readCloudConfigFile(filePath)
      if (config.mongoUrl || filePath === cloudConfigPath) return config
    } catch (err) {
      console.error('getCloudConfig error:', filePath, err)
    }
  }

  try {
    const migrated = migrateCloudConfigFromDb()
    if (migrated?.mongoUrl) {
      saveCloudConfig(migrated)
      return migrated
    }
  } catch (err) {
    console.error('getCloudConfig migrate error:', err)
  }
  return defaultCloudConfig()
}

function saveCloudConfig({ mongoUrl, lastSyncedAt, intervalMs, allowEmptyUrl = false }) {
  const current = getCloudConfig()
  let nextUrl = typeof mongoUrl === 'string' ? mongoUrl.trim() : current.mongoUrl
  if (!nextUrl && current.mongoUrl && !allowEmptyUrl) nextUrl = current.mongoUrl
  const next = {
    mongoUrl: nextUrl,
    lastSyncedAt: lastSyncedAt != null ? lastSyncedAt : current.lastSyncedAt,
    intervalMs:
      intervalMs != null
        ? CLOUD_INTERVAL_OPTIONS.has(Number(intervalMs))
          ? Number(intervalMs)
          : current.intervalMs
        : current.intervalMs
  }
  try {
    fs.mkdirSync(dbFolder, { recursive: true })
    const payload = JSON.stringify(next, null, 2)
    const tmpPath = `${cloudConfigPath}.tmp`
    fs.writeFileSync(tmpPath, payload, 'utf8')
    if (fs.existsSync(cloudConfigPath)) {
      try {
        fs.copyFileSync(cloudConfigPath, `${cloudConfigPath}.bak`)
      } catch {}
    }
    fs.renameSync(tmpPath, cloudConfigPath)
  } catch (err) {
    console.error('saveCloudConfig error:', err)
  }
  // Limpia restos viejos dentro de config si aún existieran
  try {
    db.prepare(
      `DELETE FROM app_storage WHERE key IN ('cloud_mongo_url', 'cloud_last_synced_at', 'cloud_sync_interval')`
    ).run()
  } catch {}
  return next
}

function readConfigFileBuffer() {
  // Copia exacta byte a byte del archivo en disco (sin backup/compactación)
  try {
    db.pragma('wal_checkpoint(TRUNCATE)')
  } catch {}
  if (!fs.existsSync(dbPath)) {
    return null
  }
  return fs.readFileSync(dbPath)
}

function restoreConfigFileBuffer(fileBuffer) {
  const buffer = toNodeBuffer(fileBuffer)
  if (!buffer?.length) {
    throw new Error('Buffer de config vacío')
  }

  // Reemplaza el archivo literal; cloud.json no se toca
  try {
    db.close()
  } catch {}

  for (const suffix of ['-wal', '-shm']) {
    try {
      fs.unlinkSync(dbPath + suffix)
    } catch {}
  }

  fs.writeFileSync(dbPath, buffer)
  const keptKeys = new Map(vaultKeys)
  const prevProfile = currentProfile
  reopenDatabase()
  currentProfile = getCurrentProfile() || prevProfile
  vaultKeys.clear()
  for (const [profileId, key] of keptKeys) {
    const meta = readVaultMeta(profileId)
    if (!meta?.verifier) continue
    try {
      if (decryptText(meta.verifier, key) === 'vault_ok') vaultKeys.set(profileId, key)
    } catch {}
  }
}

function stopCloudAutoSync() {
  if (cloudAutoSyncTimer) {
    clearInterval(cloudAutoSyncTimer)
    cloudAutoSyncTimer = null
  }
}

function startCloudAutoSync() {
  stopCloudAutoSync()
  const { mongoUrl, intervalMs } = getCloudConfig()
  if (!mongoUrl || !intervalMs || intervalMs <= 0) return

  cloudAutoSyncTimer = setInterval(async () => {
    if (cloudSyncInProgress) return
    const cfg = getCloudConfig()
    if (!cfg.mongoUrl || !cfg.intervalMs) return
    cloudSyncInProgress = true
    try {
      const res = await syncWithMongo(cfg.mongoUrl)
      if (!res?.ok) {
        console.error('cloud auto-sync failed:', res?.error)
      }
    } catch (err) {
      console.error('cloud auto-sync error:', err)
    } finally {
      cloudSyncInProgress = false
    }
  }, intervalMs)
}

function resolveMongoDbName(mongoUrl) {
  let dbName = 'accountmanager'
  try {
    const parsed = new URL(mongoUrl.replace(/^mongodb\+srv/, 'https').replace(/^mongodb/, 'http'))
    if (parsed.pathname && parsed.pathname.length > 1) {
      dbName = decodeURIComponent(parsed.pathname.slice(1).split('/')[0]) || dbName
    }
  } catch {}
  return dbName
}

function validateMongoUrl(mongoUrl) {
  const trimmed = String(mongoUrl || '').trim()
  if (!trimmed) return { ok: false, error: 'URL de MongoDB vacía' }
  if (!/^mongodb(\+srv)?:\/\//i.test(trimmed)) {
    return {
      ok: false,
      error: 'La URL debe empezar por mongodb:// o mongodb+srv://'
    }
  }
  try {
    const normalized = trimmed.replace(/^mongodb\+srv/i, 'https').replace(/^mongodb/i, 'http')
    const parsed = new URL(normalized)
    if (!parsed.hostname) {
      return {
        ok: false,
        error: 'Falta el host. Ejemplo: mongodb://usuario:clave@IP:PUERTO/accountmanager'
      }
    }
  } catch {
    return {
      ok: false,
      error: 'URL inválida. Formato: mongodb://usuario:clave@host:puerto/accountmanager'
    }
  }
  return { ok: true }
}

function createMongoClient(mongoUrl) {
  const options = {
    serverSelectionTimeoutMS: 15000,
    connectTimeoutMS: 15000,
    socketTimeoutMS: 45000
  }
  // Servidor único por IP:puerto (no Atlas SRV)
  if (/^mongodb:\/\//i.test(mongoUrl) && !/mongodb\+srv/i.test(mongoUrl)) {
    options.directConnection = true
  }
  return new MongoClient(mongoUrl, options)
}

function formatMongoError(err) {
  const msg = String(err?.message || err || '')
  if (/timed out|Server selection/i.test(msg)) {
    return (
      'No se pudo conectar al servidor MongoDB (timeout). ' +
      'Revisa que la IP/puerto estén abiertos, MongoDB escuche en esa interfaz y la URL sea ' +
      'mongodb://usuario:clave@host:puerto/accountmanager'
    )
  }
  if (/ECONNREFUSED/i.test(msg)) {
    return 'Conexión rechazada: MongoDB no está escuchando en ese host/puerto.'
  }
  if (/Authentication failed|bad auth|SCRAM/i.test(msg)) {
    return 'Autenticación fallida: usuario o contraseña incorrectos.'
  }
  if (/ENOTFOUND|getaddrinfo/i.test(msg)) {
    return 'No se resolvió el host de MongoDB. Revisa la URL.'
  }
  return msg
}

function toNodeBuffer(data) {
  if (!data) return null
  if (Buffer.isBuffer(data)) return data
  if (data.buffer) return Buffer.from(data.buffer)
  try {
    return Buffer.from(data)
  } catch {
    return null
  }
}

function localVaultExists() {
  try {
    const row = db.prepare(`SELECT value FROM app_storage WHERE key = 'vault_profiles'`).get()
    const profiles = row ? JSON.parse(row.value) : []
    if (Array.isArray(profiles) && profiles.length > 0) {
      for (const p of profiles) {
        if (p?.id && readVaultMeta(p.id)) return true
      }
      return true
    }
    const cur = getCurrentProfile()
    return !!readVaultMeta(cur)
  } catch {
    return false
  }
}

function inspectConfigBuffer(fileBuffer) {
  const buffer = toNodeBuffer(fileBuffer)
  if (!buffer?.length) return { hasVault: false, profiles: [], size: 0 }

  const tempPath = path.join(
    app.getPath('temp'),
    `accountmanager-config-inspect-${process.pid}-${Date.now()}.db`
  )
  fs.writeFileSync(tempPath, buffer)
  let inspectDb = null
  try {
    inspectDb = new Database(tempPath, { readonly: true, fileMustExist: true })
    const row = inspectDb.prepare(`SELECT value FROM app_storage WHERE key = 'vault_profiles'`).get()
    let profiles = []
    try {
      profiles = row ? JSON.parse(row.value) : []
    } catch {
      profiles = []
    }
    if (!Array.isArray(profiles)) profiles = []
    const meta = inspectDb
      .prepare(`SELECT key FROM app_storage WHERE key = 'vault_meta' OR key LIKE 'vault_meta:%' LIMIT 1`)
      .get()
    return {
      hasVault: !!(meta || profiles.length > 0),
      profiles,
      size: buffer.length
    }
  } catch (err) {
    console.error('inspectConfigBuffer error:', err)
    return { hasVault: false, profiles: [], size: buffer.length }
  } finally {
    try {
      inspectDb?.close()
    } catch {}
    try {
      fs.unlinkSync(tempPath)
    } catch {}
  }
}

async function findLatestSnapshot(col) {
  const latest = await col
    .find({ kind: 'sqlite_config_file', data: { $exists: true } })
    .sort({ createdAt: -1, syncedAt: -1 })
    .limit(1)
    .next()
  if (latest) return latest
  // Compatibilidad con el documento único anterior
  return col.findOne({ _id: CLOUD_FULL_DOC_ID })
}

function makeSnapshotId(date = new Date()) {
  const stamp = date.toISOString().replace(/[:.]/g, '-').slice(0, 19) // 2026-08-27T04-26-05
  return `config_${stamp}`
}

async function saveSnapshotExact(col, fileBuffer, { createdAt } = {}) {
  const now = Date.now()
  const latest = await findLatestSnapshot(col)
  const latestCreated = latest?.createdAt || latest?.syncedAt || 0
  const within24h = latest && latestCreated && now - latestCreated < CLOUD_SNAPSHOT_MS

  let docId
  let isNew = false
  let snapshotCreatedAt

  if (within24h) {
    // Mismo archivo del periodo actual (< 24h): actualizar in-place
    docId = latest._id
    snapshotCreatedAt = latestCreated
  } else {
    // Han pasado 24h (o no hay snapshot): crear archivo nuevo con nueva fecha
    isNew = true
    snapshotCreatedAt = createdAt || now
    docId = makeSnapshotId(new Date(snapshotCreatedAt))
  }

  await col.updateOne(
    { _id: docId },
    {
      $set: {
        kind: 'sqlite_config_file',
        filename: 'config',
        sourcePath: dbPath,
        contentType: 'application/x-sqlite3',
        data: fileBuffer,
        size: fileBuffer.length,
        syncedAt: now,
        createdAt: snapshotCreatedAt,
        dayKey: new Date(snapshotCreatedAt).toISOString().slice(0, 10)
      }
    },
    { upsert: true }
  )

  // Puntero al último snapshot (para restore rápido)
  await col.updateOne(
    { _id: 'accountmanager_config_latest' },
    {
      $set: {
        kind: 'sqlite_config_pointer',
        snapshotId: docId,
        size: fileBuffer.length,
        syncedAt: now,
        createdAt: snapshotCreatedAt
      }
    },
    { upsert: true }
  )

  // Limitar historial (conserva los más recientes)
  const old = await col
    .find({ kind: 'sqlite_config_file' })
    .sort({ createdAt: -1 })
    .skip(CLOUD_SNAPSHOT_KEEP)
    .project({ _id: 1 })
    .toArray()
  if (old.length) {
    await col.deleteMany({ _id: { $in: old.map((d) => d._id) } })
  }

  return {
    docId,
    isNew,
    createdAt: snapshotCreatedAt,
    syncedAt: now,
    size: fileBuffer.length
  }
}

function notifyCloudDataChanged(extra = {}) {
  BrowserWindow.getAllWindows().forEach((win) => {
    if (win.isDestroyed()) return
    for (const key of ['projects', 'accounts', 'notes', 'vault_profiles', 'vault_current_profile']) {
      win.webContents.send('storage:updated', { key })
    }
    win.webContents.send('cloud:synced', extra)
    if (extra.appliedRemote) {
      win.webContents.send('cloud:restored', { lastSyncedAt: extra.lastSyncedAt, reload: false })
    }
  })
}

async function syncWithMongo(mongoUrl) {
  const check = validateMongoUrl(mongoUrl)
  if (!check.ok) return check

  const client = createMongoClient(mongoUrl.trim())
  try {
    await client.connect()
    const mongoDb = client.db(resolveMongoDbName(mongoUrl))
    const col = mongoDb.collection('accountmanager_files')
    const remoteDoc = await findLatestSnapshot(col)
    const localSyncedAt = getCloudConfig().lastSyncedAt || 0
    const remoteSyncedAt = remoteDoc?.syncedAt || 0
    const remoteBuffer = toNodeBuffer(remoteDoc?.data)
    const localBuffer = readConfigFileBuffer()
    const sameFile =
      !!remoteBuffer?.length &&
      !!localBuffer?.length &&
      remoteBuffer.equals(localBuffer)
    if (sameFile) {
      const syncedAt = Math.max(remoteSyncedAt, localSyncedAt)
      saveCloudConfig({ mongoUrl: mongoUrl.trim(), lastSyncedAt: syncedAt })
      return {
        ok: true,
        unchanged: true,
        appliedRemote: false,
        size: localBuffer.length,
        lastSyncedAt: syncedAt
      }
    }

    const remoteInfo = remoteBuffer
      ? inspectConfigBuffer(remoteBuffer)
      : { hasVault: false, profiles: [], size: 0 }
    const localHasVault = localVaultExists()

    let appliedRemote = false

    const remoteMuchLarger =
      remoteInfo.size > 0 &&
      remoteInfo.size >= 50 * 1024 &&
      (!localHasVault ||
        remoteInfo.size > (fs.existsSync(dbPath) ? fs.statSync(dbPath).size * 1.25 : 0))

    const shouldRestore =
      !!remoteBuffer &&
      remoteInfo.hasVault &&
      (!localHasVault || remoteSyncedAt > localSyncedAt || (remoteMuchLarger && !localHasVault))

    if (shouldRestore) {
      restoreConfigFileBuffer(remoteBuffer)
      appliedRemote = true
    }

    if (!localVaultExists() && remoteInfo.hasVault && !appliedRemote) {
      restoreConfigFileBuffer(remoteBuffer)
      appliedRemote = true
    }

    const fileBuffer = readConfigFileBuffer()
    if (!fileBuffer?.length) {
      return { ok: false, error: 'No se pudo leer C:\\AccountManager\\config' }
    }
    if (fileBuffer.length > CLOUD_MAX_FILE_BYTES) {
      return {
        ok: false,
        error: `El archivo config supera el límite de MongoDB (${Math.round(CLOUD_MAX_FILE_BYTES / (1024 * 1024))}MB)`
      }
    }

    if (!localVaultExists() && !remoteInfo.hasVault) {
      const saved = await saveSnapshotExact(col, fileBuffer)
      saveCloudConfig({ mongoUrl: mongoUrl.trim(), lastSyncedAt: saved.syncedAt })
      return {
        ok: true,
        size: saved.size,
        sourcePath: dbPath,
        appliedRemote: false,
        emptyLocalAndRemote: true,
        snapshotId: saved.docId,
        snapshotNew: saved.isNew,
        lastSyncedAt: saved.syncedAt,
        warning:
          'No hay perfiles en local ni en MongoDB. Configura el vault aquí o sincroniza primero desde el PC que tiene los datos.'
      }
    }

    // No subir un config más pequeño encima si el remoto es mayor y no restauramos aún
    if (
      remoteInfo.hasVault &&
      remoteInfo.size > fileBuffer.length &&
      remoteSyncedAt >= localSyncedAt &&
      !appliedRemote
    ) {
      restoreConfigFileBuffer(remoteBuffer)
      appliedRemote = true
      saveCloudConfig({ mongoUrl: mongoUrl.trim(), lastSyncedAt: remoteSyncedAt })
      notifyCloudDataChanged({ lastSyncedAt: remoteSyncedAt, appliedRemote: true })
      return {
        ok: true,
        size: remoteInfo.size,
        sourcePath: dbPath,
        appliedRemote: true,
        lastSyncedAt: remoteSyncedAt,
        warning: `Se restauró el backup remoto más grande (${remoteInfo.size} bytes).`
      }
    }

    const saved = await saveSnapshotExact(col, fileBuffer)
    saveCloudConfig({ mongoUrl: mongoUrl.trim(), lastSyncedAt: saved.syncedAt })

    notifyCloudDataChanged({
      lastSyncedAt: saved.syncedAt,
      ok: true,
      appliedRemote,
      size: saved.size,
      snapshotId: saved.docId,
      snapshotNew: saved.isNew
    })

    return {
      ok: true,
      size: saved.size,
      sourcePath: dbPath,
      appliedRemote,
      lastSyncedAt: saved.syncedAt,
      snapshotId: saved.docId,
      snapshotNew: saved.isNew,
      profiles: appliedRemote ? remoteInfo.profiles?.length || 0 : undefined
    }
  } catch (err) {
    console.error('cloud sync error:', err)
    return { ok: false, error: formatMongoError(err) }
  } finally {
    try {
      await client.close()
    } catch {}
  }
}

function nsKey(key) {
  if (isReservedKey(key)) return key
  return `p:${currentProfile}:${key}`
}

function setData(key, value) {
  // Bypass encryption for vault meta
  if (
    key === 'vault_meta' ||
    key.startsWith('vault_meta:') ||
    key === 'vault_profiles' ||
    key === 'vault_current_profile'
  ) {
    db.prepare(
      `
      INSERT INTO app_storage (key, value)
      VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `
    ).run(key, JSON.stringify(value))
    return
  }
  const effectiveKey = nsKey(key)
  const raw = JSON.stringify(value)
  const k = vaultKeys.get(currentProfile)
  const toStore = k ? JSON.stringify(encryptText(raw, k)) : raw
  db.prepare(
    `
    INSERT INTO app_storage (key, value)
    VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `
  ).run(effectiveKey, toStore)
  
  // Update vault stats for projects and accounts
  if (key === 'projects' || key === 'accounts') {
    try {
      const projectsKey = nsKey('projects')
      const accountsKey = nsKey('accounts')
      
      let projectCount = 0
      let accountCount = 0
      
      if (key === 'projects') {
        projectCount = Array.isArray(value) ? value.length : 0
        // Get current accounts count
        const accountsRow = db.prepare(`SELECT value FROM app_storage WHERE key = ?`).get(accountsKey)
        if (accountsRow) {
          try {
            const accountsData = k ? JSON.parse(decryptText(JSON.parse(accountsRow.value), k)) : JSON.parse(accountsRow.value)
            const accounts = JSON.parse(accountsData)
            accountCount = Array.isArray(accounts) ? accounts.filter(a => !a.deletedAt).length : 0
          } catch {}
        }
      } else if (key === 'accounts') {
        accountCount = Array.isArray(value) ? value.filter(a => !a.deletedAt).length : 0
        // Get current projects count
        const projectsRow = db.prepare(`SELECT value FROM app_storage WHERE key = ?`).get(projectsKey)
        if (projectsRow) {
          try {
            const projectsData = k ? JSON.parse(decryptText(JSON.parse(projectsRow.value), k)) : JSON.parse(projectsRow.value)
            const projects = JSON.parse(projectsData)
            projectCount = Array.isArray(projects) ? projects.length : 0
          } catch {}
        }
      }
      
      updateVaultStats(currentProfile, projectCount, accountCount)
    } catch (error) {
      console.error('Error updating vault stats in setData:', error)
    }
  }
}
function getData(key) {
  const effectiveKey = nsKey(key)
  const row = db.prepare(`SELECT value FROM app_storage WHERE key = ?`).get(effectiveKey)
  if (!row) return null
  if (isReservedKey(key)) {
    try {
      return JSON.parse(row.value)
    } catch {
      return null
    }
  }
  // Try parse value; decrypt if envelope
  let parsed
  try {
    parsed = JSON.parse(row.value)
  } catch {
    // unexpected raw string
    return null
  }
  if (isEncryptedEnvelope(parsed)) {
    const k = vaultKeys.get(currentProfile)
    if (!k) return null
    try {
      const plain = decryptText(parsed, k)
      return JSON.parse(plain)
    } catch (err) {
      console.error('Vault decrypt error:', err)
      return null
    }
  }
  return parsed
}
function deleteData(key) {
  const effectiveKey = nsKey(key)
  db.prepare(`DELETE FROM app_storage WHERE key = ?`).run(effectiveKey)
}

ipcMain.handle('localStorage', async (e, { event, data }) => {
  console.log('LocalStorage: ', event, data)
  switch (event) {
    case 'set':
      setData(data.key, data.value)
      // broadcast update
      BrowserWindow.getAllWindows().forEach((win) =>
        win.webContents.send('storage:updated', { key: data.key })
      )
      break
    case 'get':
      return getData(data.key)
    case 'delete':
      deleteData(data.key)
      BrowserWindow.getAllWindows().forEach((win) =>
        win.webContents.send('storage:updated', { key: data.key })
      )
      break
  }
})

// App info
ipcMain.handle('app:getVersion', async () => {
  return app.getVersion()
})

// Handler to get extension status
ipcMain.handle('extension:getStatus', async () => {
  const now = new Date()
  const isConnected = lastExtensionActivity && (now - lastExtensionActivity) < 30000 // 30 seconds
  
  return {
    connected: isConnected,
    lastActivity: lastExtensionActivity,
    stats: extensionStats,
    serverRunning: httpServer && httpServer.listening,
    serverPort: HTTP_PORT
  }
})

// Window controls IPC handlers
ipcMain.handle('window:minimize', async () => {
  const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0]
  if (win) win.minimize()
})

ipcMain.handle('window:isMaximized', async () => {
  const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0]
  return win ? win.isMaximized() : false
})

ipcMain.handle('window:toggleMaximize', async () => {
  const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0]
  if (!win) return
  if (win.isMaximized()) win.unmaximize()
  else win.maximize()
})

ipcMain.handle('window:close', async () => {
  // Instead of closing, hide the window to tray
  if (mainWindow) {
    mainWindow.hide()
  }
})

ipcMain.handle('links:openExternal', async (_e, url) => {
  if (typeof url === 'string' && url.length > 0) {
    await shell.openExternal(url)
  }
})

ipcMain.handle('app:installUpdate', () => {
  autoUpdater.quitAndInstall()
})

ipcMain.handle('app:startDownloadUpdate', () => {
  autoUpdater.downloadUpdate()
})

// Vault IPC handlers
function readVaultMeta(profileId = currentProfile) {
  try {
    const key = `vault_meta:${profileId}`
    const row = db.prepare(`SELECT value FROM app_storage WHERE key = ?`).get(key)
    return row ? JSON.parse(row.value) : null
  } catch {
    return null
  }
}
function writeVaultMeta(meta, profileId = currentProfile) {
  const key = `vault_meta:${profileId}`
  db.prepare(
    `
    INSERT INTO app_storage (key, value)
    VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `
  ).run(key, JSON.stringify(meta))
}

function updateVaultStats(profileId, projectCount, accountCount) {
  try {
    const row = db.prepare(`SELECT value FROM app_storage WHERE key = 'vault_stats'`).get()
    const stats = row ? JSON.parse(row.value) : {}
    stats[profileId] = { projectCount, accountCount, lastUpdated: Date.now() }
    db.prepare(
      `
      INSERT INTO app_storage (key, value)
      VALUES ('vault_stats', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `
    ).run(JSON.stringify(stats))
  } catch (error) {
    console.error('Error updating vault stats:', error)
  }
}

function getVaultStats() {
  try {
    const row = db.prepare(`SELECT value FROM app_storage WHERE key = 'vault_stats'`).get()
    return row ? JSON.parse(row.value) : {}
  } catch (error) {
    console.error('Error getting vault stats:', error)
    return {}
  }
}

function removeVaultStats(profileId) {
  try {
    const row = db.prepare(`SELECT value FROM app_storage WHERE key = 'vault_stats'`).get()
    const stats = row ? JSON.parse(row.value) : {}
    delete stats[profileId]
    db.prepare(
      `
      INSERT INTO app_storage (key, value)
      VALUES ('vault_stats', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `
    ).run(JSON.stringify(stats))
  } catch (error) {
    console.error('Error removing vault stats:', error)
  }
}

function encryptAllExisting(profileId = currentProfile) {
  const prefix = `p:${profileId}:`
  const rows = db.prepare(`SELECT key, value FROM app_storage WHERE key LIKE ?`).all(`${prefix}%`)
  const k = vaultKeys.get(profileId)
  for (const row of rows) {
    // if already envelope, skip
    let parsed
    try {
      parsed = JSON.parse(row.value)
    } catch {
      continue
    }
    if (isEncryptedEnvelope(parsed)) continue
    const raw = row.value // plain JSON string of the value
    const envelope = encryptText(raw, k)
    db.prepare(`UPDATE app_storage SET value = ? WHERE key = ?`).run(
      JSON.stringify(envelope),
      row.key
    )
  }
}

// Re-encrypt all existing data for a profile from oldKey to newKey
function reEncryptAllExisting(profileId, oldKey, newKey) {
  const prefix = `p:${profileId}:`
  const rows = db.prepare(`SELECT key, value FROM app_storage WHERE key LIKE ?`).all(`${prefix}%`)
  for (const row of rows) {
    let parsed
    try {
      parsed = JSON.parse(row.value)
    } catch {
      // if value isn't valid JSON, skip
      continue
    }
    if (isEncryptedEnvelope(parsed)) {
      // decrypt with oldKey then re-encrypt with newKey
      try {
        const plain = decryptText(parsed, oldKey)
        const envelope = encryptText(plain, newKey)
        db.prepare(`UPDATE app_storage SET value = ? WHERE key = ?`).run(
          JSON.stringify(envelope),
          row.key
        )
      } catch (err) {
        // if decryption fails for a row, skip to avoid data loss
        console.error('Re-encrypt failed for key', row.key, err)
      }
    } else {
      // plaintext -> encrypt with newKey
      const envelope = encryptText(row.value, newKey)
      db.prepare(`UPDATE app_storage SET value = ? WHERE key = ?`).run(
        JSON.stringify(envelope),
        row.key
      )
    }
  }
}

// Migration: move un-namespaced app keys into default profile namespace
function migrateToProfiles() {
  const legacyKeys = ['projects', 'accounts', 'notes', 'passwordSettings', 'usernameSettings']
  for (const k of legacyKeys) {
    const row = db.prepare(`SELECT value FROM app_storage WHERE key = ?`).get(k)
    if (!row) continue
    // move to namespaced key
    const ns = `p:default:${k}`
    // if destination already exists, skip move
    const exists = db.prepare(`SELECT 1 FROM app_storage WHERE key = ?`).get(ns)
    if (!exists) {
      db.prepare(
        `
        INSERT INTO app_storage (key, value)
        VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `
      ).run(ns, row.value)
    }
    // delete legacy
    db.prepare(`DELETE FROM app_storage WHERE key = ?`).run(k)
  }
}

ipcMain.handle('vault:status', async () => {
  const profRow = db.prepare(`SELECT value FROM app_storage WHERE key = 'vault_profiles'`).get()
  const profiles = profRow ? JSON.parse(profRow.value) : []
  const cur = getCurrentProfile()
  const meta = readVaultMeta(cur)
  const locked = !vaultKeys.get(cur)
  return { hasVault: !!meta, locked, currentProfile: cur, profiles }
})

ipcMain.handle('vault:setup', async (_e, { password, profileName }) => {
  if (typeof password !== 'string' || password.trim().length < 6) {
    return { ok: false, error: 'Contraseña demasiado corta' }
  }
  // create profile if needed
  const cur = getCurrentProfile()
  let profiles = []
  try {
    const row = db.prepare(`SELECT value FROM app_storage WHERE key = 'vault_profiles'`).get()
    profiles = row ? JSON.parse(row.value) : []
  } catch {}
  let targetId = cur || 'default'
  if (!profiles.find((p) => p.id === targetId)) {
    let name =
      typeof profileName === 'string' && profileName.trim().length > 0
        ? profileName.trim()
        : 'Cuenta por defecto'
    if (name.length > 20) {
      return { ok: false, error: 'El nombre debe tener máximo 20 caracteres' }
    }
    profiles.push({ id: targetId, name, createdAt: Date.now() })
    db.prepare(
      `
      INSERT INTO app_storage (key, value)
      VALUES ('vault_profiles', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `
    ).run(JSON.stringify(profiles))
  }
  // migration of legacy keys into default namespace
  if (targetId === 'default') migrateToProfiles()
  const salt = crypto.randomBytes(16).toString('base64')
  const derived = deriveKey(password, salt)
  vaultKeys.set(targetId, derived)
  // store verifier encrypted with the new key
  const verifier = encryptText('vault_ok', derived)
  writeVaultMeta({ salt, verifier }, targetId)
  encryptAllExisting(targetId)
  setCurrentProfile(targetId)
  // Notify renderer profiles list updated
  BrowserWindow.getAllWindows().forEach((win) =>
    win.webContents.send('storage:updated', { key: 'vault_profiles' })
  )
  return { ok: true, profileId: targetId }
})

ipcMain.handle('vault:unlock', async (_e, { password, profileId }) => {
  const targetId =
    typeof profileId === 'string' && profileId.length > 0 ? profileId : getCurrentProfile()
  const meta = readVaultMeta(targetId)
  if (!meta?.salt || !meta?.verifier) {
    return { ok: false, error: 'Vault no configurado' }
  }
  try {
    const key = deriveKey(password, meta.salt)
    const plain = decryptText(meta.verifier, key)
    if (plain !== 'vault_ok') {
      return { ok: false, error: 'Contraseña incorrecta' }
    }
    vaultKeys.set(targetId, key)
    setCurrentProfile(targetId)
    return { ok: true, profileId: targetId }
  } catch (err) {
    console.error('vault:unlock error', err)
    return { ok: false, error: 'Desbloqueo falló' }
  }
})

ipcMain.handle('vault:lock', async () => {
  const cur = getCurrentProfile()
  vaultKeys.delete(cur)
  return { ok: true }
})

// Profiles management
ipcMain.handle('vault:profiles:list', async () => {
  try {
    const row = db.prepare(`SELECT value FROM app_storage WHERE key = 'vault_profiles'`).get()
    const profiles = row ? JSON.parse(row.value) : []
    const cur = getCurrentProfile()
    return { ok: true, profiles, currentProfile: cur }
  } catch (err) {
    return { ok: false, error: String(err) }
  }
})

// Update profile name/note
ipcMain.handle('vault:profiles:update', async (_e, { id, name, note }) => {
  try {
    if (typeof id !== 'string' || id.length === 0) return { ok: false, error: 'ID inválido' }
    const row = db.prepare(`SELECT value FROM app_storage WHERE key = 'vault_profiles'`).get()
    const profiles = row ? JSON.parse(row.value) : []
    const idx = profiles.findIndex((p) => p.id === id)
    if (idx < 0) return { ok: false, error: 'Cuenta no encontrada' }
    const current = profiles[idx]
    const next = { ...current }
    if (typeof name === 'string') {
      const trimmed = name.trim()
      if (trimmed.length > 20) {
        return { ok: false, error: 'El nombre debe tener máximo 20 caracteres' }
      }
      next.name = trimmed || current.name
    }
    if (typeof note === 'string') next.note = note
    profiles[idx] = next
    db.prepare(
      `
      INSERT INTO app_storage (key, value)
      VALUES ('vault_profiles', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `
    ).run(JSON.stringify(profiles))
    // Notify renderer profiles list updated
    BrowserWindow.getAllWindows().forEach((win) =>
      win.webContents.send('storage:updated', { key: 'vault_profiles' })
    )
    return { ok: true, profile: next }
  } catch (err) {
    return { ok: false, error: String(err) }
  }
})

// Change master password for a profile
ipcMain.handle('vault:password:change', async (_e, { oldPassword, newPassword, profileId }) => {
  try {
    const targetId =
      typeof profileId === 'string' && profileId.length > 0 ? profileId : getCurrentProfile()
    const meta = readVaultMeta(targetId)
    if (!meta?.salt || !meta?.verifier) {
      return { ok: false, error: 'Cuenta no configurada' }
    }
    if (typeof oldPassword !== 'string' || oldPassword.trim().length === 0) {
      return { ok: false, error: 'Ingresa la contraseña actual' }
    }
    if (typeof newPassword !== 'string' || newPassword.trim().length < 6) {
      return { ok: false, error: 'La nueva contraseña es demasiado corta' }
    }
    // verify old password
    let oldKey
    try {
      oldKey = deriveKey(oldPassword, meta.salt)
      const plain = decryptText(meta.verifier, oldKey)
      if (plain !== 'vault_ok') {
        return { ok: false, error: 'Contraseña actual incorrecta' }
      }
    } catch (err) {
      return { ok: false, error: 'Verificación fallida' }
    }
    // derive new key with fresh salt
    const newSalt = crypto.randomBytes(16).toString('base64')
    const newKey = deriveKey(newPassword, newSalt)
    // re-encrypt all existing data
    reEncryptAllExisting(targetId, oldKey, newKey)
    // store new verifier and update key in memory
    vaultKeys.set(targetId, newKey)
    const verifier = encryptText('vault_ok', newKey)
    writeVaultMeta({ salt: newSalt, verifier }, targetId)
    return { ok: true }
  } catch (err) {
    console.error('vault:password:change error', err)
    return { ok: false, error: 'No se pudo cambiar la contraseña' }
  }
})

ipcMain.handle('vault:profiles:create', async (_e, { name, id }) => {
  const profNameRaw = (name || '').trim()
  if (profNameRaw.length > 20) {
    return { ok: false, error: 'El nombre debe tener máximo 20 caracteres' }
  }
  const profName = profNameRaw || 'Nueva cuenta'
  const profId = (id || '').trim() || `p${Date.now().toString(36)}`
  try {
    const row = db.prepare(`SELECT value FROM app_storage WHERE key = 'vault_profiles'`).get()
    const profiles = row ? JSON.parse(row.value) : []
    if (profiles.find((p) => p.id === profId)) {
      return { ok: false, error: 'ID de cuenta ya existe' }
    }
    profiles.push({ id: profId, name: profName, createdAt: Date.now() })
    db.prepare(
      `
      INSERT INTO app_storage (key, value)
      VALUES ('vault_profiles', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `
    ).run(JSON.stringify(profiles))
    // set selected profile
    setCurrentProfile(profId)
    // Notify renderer profiles list updated
    BrowserWindow.getAllWindows().forEach((win) =>
      win.webContents.send('storage:updated', { key: 'vault_profiles' })
    )
    return { ok: true, profileId: profId }
  } catch (err) {
    return { ok: false, error: String(err) }
  }
})

ipcMain.handle('vault:profiles:select', async (_e, { id }) => {
  if (typeof id !== 'string' || id.length === 0) return { ok: false, error: 'ID inválido' }
  setCurrentProfile(id)
  return { ok: true }
})

ipcMain.handle('vault:profiles:delete', async (_e, { id, password }) => {
  try {
    if (typeof id !== 'string' || id.length === 0) return { ok: false, error: 'ID inválido' }
    if (typeof password !== 'string' || password.length === 0) {
      return { ok: false, error: 'Ingresa la contraseña' }
    }
    const meta = readVaultMeta(id)
    if (!meta?.salt || !meta?.verifier) {
      return { ok: false, error: 'Cuenta no configurada o inválida' }
    }
    // verify password against verifier
    let verified = false
    try {
      const key = deriveKey(password, meta.salt)
      const plain = decryptText(meta.verifier, key)
      verified = plain === 'vault_ok'
    } catch {}
    if (!verified) return { ok: false, error: 'Contraseña incorrecta' }

    // remove vault meta for this profile
    db.prepare(`DELETE FROM app_storage WHERE key = ?`).run(`vault_meta:${id}`)

    // remove all namespaced keys for this profile
    const prefix = `p:${id}:`
    db.prepare(`DELETE FROM app_storage WHERE key LIKE ?`).run(`${prefix}%`)

    // update profiles list
    let profiles = []
    try {
      const row = db.prepare(`SELECT value FROM app_storage WHERE key = 'vault_profiles'`).get()
      profiles = row ? JSON.parse(row.value) : []
    } catch {}
    profiles = profiles.filter((p) => p.id !== id)
    db.prepare(
      `
      INSERT INTO app_storage (key, value)
      VALUES ('vault_profiles', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `
    ).run(JSON.stringify(profiles))
    // Notify renderer profiles list updated
    BrowserWindow.getAllWindows().forEach((win) =>
      win.webContents.send('storage:updated', { key: 'vault_profiles' })
    )

    // remove vault stats
    removeVaultStats(id)

    // clear key from memory
    vaultKeys.delete(id)

    // adjust current profile
    let nextProfile = null
    if (profiles.length > 0) {
      nextProfile = profiles[0].id
      setCurrentProfile(nextProfile)
    } else {
      // no profiles left -> clear current
      setCurrentProfile('default')
    }
    return { ok: true, nextProfileId: nextProfile, remaining: profiles.length }
  } catch (err) {
    return { ok: false, error: String(err) }
  }
})

ipcMain.handle('vault:stats:get', async () => {
  try {
    const stats = getVaultStats()
    return { ok: true, stats }
  } catch (err) {
    return { ok: false, error: String(err) }
  }
})

ipcMain.handle('vault:stats:update', async (_e, { profileId, projectCount, accountCount }) => {
  try {
    updateVaultStats(profileId, projectCount, accountCount)
    return { ok: true }
  } catch (err) {
    return { ok: false, error: String(err) }
  }
})

// App helpers
ipcMain.handle('app:reload', async () => {
  const win = BrowserWindow.getAllWindows()[0]
  if (win) {
    win.reload()
    return { ok: true }
  }
  return { ok: false, error: 'Sin ventana' }
})

// Attachments handling
const attachmentsFolder = path.join(app.getPath('userData'), 'attachments')
try {
  fs.mkdirSync(attachmentsFolder, { recursive: true })
} catch {}

ipcMain.handle('attachments:choose', async () => {
  const res = await dialog.showOpenDialog({
    title: 'Selecciona archivo para adjuntar',
    properties: ['openFile'],
    filters: [
      { name: 'Todos', extensions: ['*'] },
      { name: 'Imágenes', extensions: ['png', 'jpg', 'jpeg', 'gif', 'svg'] },
      { name: 'Documentos', extensions: ['pdf', 'txt', 'md', 'docx', 'xlsx', 'csv'] }
    ]
  })
  if (res.canceled || !res.filePaths?.[0]) return null
  return res.filePaths[0]
})

ipcMain.handle('attachments:save', async (_e, { sourcePath }) => {
  if (!sourcePath || !fs.existsSync(sourcePath)) return null
  const base = path.basename(sourcePath)
  const safeBase = base.replace(/[^a-zA-Z0-9_.-]/g, '_')
  const unique = `${Date.now()}_${Math.random().toString(36).slice(2)}_${safeBase}`
  const destPath = path.join(attachmentsFolder, unique)
  fs.copyFileSync(sourcePath, destPath)
  return { path: destPath, filename: safeBase }
})

// Export handlers
ipcMain.handle('export:csv', async (_e, { filenameHint = 'export', content }) => {
  if (typeof content !== 'string') return { ok: false, error: 'Invalid content' }
  const { canceled, filePath } = await dialog.showSaveDialog({
    title: 'Guardar CSV',
    defaultPath: `${filenameHint}.csv`,
    filters: [{ name: 'CSV', extensions: ['csv'] }]
  })
  if (canceled || !filePath) return { ok: false, canceled: true }
  fs.writeFileSync(filePath, content, 'utf-8')
  return { ok: true, filePath }
})

ipcMain.handle('export:pdf', async (_e, { filenameHint = 'export', html }) => {
  try {
    const hidden = new BrowserWindow({ show: false, webPreferences: { sandbox: true } })
    await hidden.loadURL(
      `data:text/html;charset=utf-8,${encodeURIComponent(html || '<html><body></body></html>')}`
    )
    const pdfBuffer = await hidden.webContents.printToPDF({})
    const { canceled, filePath } = await dialog.showSaveDialog({
      title: 'Guardar PDF',
      defaultPath: `${filenameHint}.pdf`,
      filters: [{ name: 'PDF', extensions: ['pdf'] }]
    })
    if (canceled || !filePath) return { ok: false, canceled: true }
    fs.writeFileSync(filePath, pdfBuffer)
    hidden.destroy()
    return { ok: true, filePath }
  } catch (err) {
    console.error('export:pdf error', err)
    return { ok: false, error: String(err) }
  }
})

// ===== Legacy import (C:\AccountManager\Category) =====
const LEGACY_ROOT = path.normalize('C:\\AccountManager\\Category')

ipcMain.handle('import:scanLegacy', async () => {
  try {
    const exists = fs.existsSync(LEGACY_ROOT)
    if (!exists) return { exists: false, path: LEGACY_ROOT, folders: [], hasContent: false }
    const entries = fs.readdirSync(LEGACY_ROOT, { withFileTypes: true })
    const folders = entries
      .filter((d) => d.isDirectory())
      .map((d) => {
        const folderPath = path.join(LEGACY_ROOT, d.name)
        let fileCount = 0
        try {
          const inner = fs.readdirSync(folderPath, { withFileTypes: true })
          fileCount = inner
            .filter((f) => f.isFile())
            .filter((f) => path.extname(f.name).toLowerCase() === '.accountmanager').length
        } catch {}
        return { name: d.name, path: folderPath, fileCount }
      })
      .filter((f) => f.fileCount > 0)
    return { exists: true, path: LEGACY_ROOT, folders, hasContent: folders.length > 0 }
  } catch (err) {
    return {
      exists: false,
      path: LEGACY_ROOT,
      folders: [],
      hasContent: false,
      error: String(err?.message || err)
    }
  }
})

ipcMain.handle('import:openLegacyFolder', async () => {
  try {
    if (!fs.existsSync(LEGACY_ROOT)) return false
    await shell.openPath(LEGACY_ROOT)
    return true
  } catch {
    return false
  }
})

ipcMain.handle('import:executeLegacy', async (_e, { profileId }) => {
  try {
    if (!fs.existsSync(LEGACY_ROOT)) return { ok: false, error: 'not-found' }
    const prevProfile = currentProfile
    const target = profileId || prevProfile || getCurrentProfile()
    currentProfile = target

    const now = Date.now()
    const existingProjects = Array.isArray(getData('projects')) ? getData('projects') : []
    const existingAccounts = Array.isArray(getData('accounts')) ? getData('accounts') : []

    const entries = fs.readdirSync(LEGACY_ROOT, { withFileTypes: true })
    let projectsAdded = 0
    let accountsAdded = 0

    for (const dirent of entries) {
      if (!dirent.isDirectory()) continue
      const folderPath = path.join(LEGACY_ROOT, dirent.name)
      let inner
      try {
        inner = fs.readdirSync(folderPath, { withFileTypes: true })
      } catch {
        continue
      }
      const files = inner
        .filter((f) => f.isFile())
        .filter((f) => path.extname(f.name).toLowerCase() === '.accountmanager')
      if (files.length === 0) continue

      const projectId = crypto.randomUUID()
      const project = {
        id: projectId,
        name: dirent.name,
        description: 'imported form old version',
        icon: 'FolderIcon',
        createdAt: now
      }
      existingProjects.push(project)
      projectsAdded += 1

      for (const file of files) {
        const filePath = path.join(folderPath, file.name)
        let raw = ''
        try {
          raw = fs.readFileSync(filePath, 'utf8')
        } catch {}

        const firstLine = (raw || '').split(/\r?\n/)[0] || ''
        const parts = firstLine.split('|/|').map((s) => s.trim())
        const noteStr = parts[0] || ''
        const emailStr = parts[1] || ''
        const passwordStr = parts[2] || ''

        const displayName = noteStr || path.parse(file.name).name

        const account = {
          id: crypto.randomUUID(),
          projectId,
          name: displayName,
          email: emailStr,
          username: '',
          password: passwordStr,
          note: noteStr,
          createdAt: now,
          history: [
            {
              timestamp: now,
              type: 'create',
              source: 'import',
              snapshot: { name: displayName, email: emailStr, password: passwordStr }
            }
          ]
        }
        existingAccounts.push(account)
        accountsAdded += 1
      }
    }

    setData('projects', existingProjects)
    setData('accounts', existingAccounts)

    // Restore previous profile context
    currentProfile = prevProfile

    // Notify renderer storage changed
    BrowserWindow.getAllWindows().forEach((win) => {
      win.webContents.send('storage:updated', { key: 'projects' })
      win.webContents.send('storage:updated', { key: 'accounts' })
    })

    return { ok: true, projectsAdded, accountsAdded }
  } catch (err) {
    return { ok: false, error: String(err?.message || err) }
  }
})

ipcMain.handle('cloud:getConfig', async () => {
  return getCloudConfig()
})

ipcMain.handle('cloud:saveConfig', async (_e, payload = {}) => {
  const mongoUrl = typeof payload.mongoUrl === 'string' ? payload.mongoUrl.trim() : undefined
  const intervalMs = payload.intervalMs != null ? Number(payload.intervalMs) : undefined
  saveCloudConfig({ mongoUrl, intervalMs })
  startCloudAutoSync()
  return getCloudConfig()
})

ipcMain.handle('cloud:sync', async (_e, mongoUrl) => {
  const url =
    typeof mongoUrl === 'string' && mongoUrl.trim()
      ? mongoUrl.trim()
      : getCloudConfig().mongoUrl
  if (url) {
    saveCloudConfig({ mongoUrl: url })
    startCloudAutoSync()
  }
  if (cloudSyncInProgress) {
    return { ok: false, error: 'Ya hay una sincronización en curso' }
  }
  cloudSyncInProgress = true
  try {
    return await syncWithMongo(url)
  } finally {
    cloudSyncInProgress = false
  }
})
