const { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, screen, shell, dialog } = require('electron')
const path = require('path')
const fs = require('fs')

const NOTES_FILE     = path.join(app.getPath('userData'), 'notely.json')
const NOTES_FILE_OLD = path.join(app.getPath('userData'), 'sticky-notes.json')
const GITHUB_RELEASES = 'https://api.github.com/repos/eric-ruelas/notely/releases/latest'
const noteWindows = new Map()
const geoTimers = new Map()
const collapsedNotes = new Map() // id -> { width, height } to restore on expand
const zoomedNotes = new Set()
const TRASH_DAYS = 30
let isQuitting = false
let tray = null
let notesCache = null
let diskWriteTimer = null
let pendingUpdate = null  // { version, url } when a newer release is found

function loadNotes() {
  if (notesCache) return notesCache
  try {
    // Migrate from old filename if needed
    if (!fs.existsSync(NOTES_FILE) && fs.existsSync(NOTES_FILE_OLD)) {
      fs.renameSync(NOTES_FILE_OLD, NOTES_FILE)
    }
    if (fs.existsSync(NOTES_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(NOTES_FILE, 'utf8'))
      if (Array.isArray(parsed)) notesCache = parsed
    }
  } catch {}
  if (!notesCache) notesCache = []
  return notesCache
}

function saveNotes(notes) {
  notesCache = notes
  clearTimeout(diskWriteTimer)
  diskWriteTimer = setTimeout(() => {
    try { fs.writeFileSync(NOTES_FILE, JSON.stringify(notesCache, null, 2)) } catch {}
    refreshTray()
  }, 300)
}

function flushNotes() {
  clearTimeout(diskWriteTimer)
  if (notesCache) try { fs.writeFileSync(NOTES_FILE, JSON.stringify(notesCache, null, 2)) } catch {}
}

// Geometry worth saving: a collapsed note keeps its expanded size, and a zoomed
// note keeps whatever it had before zooming.
function savedGeometry(id, win) {
  if (zoomedNotes.has(id)) return {}
  const [x, y] = win.getPosition()
  const [w, h] = win.getSize()
  const { width, height } = collapsedNotes.get(id) ?? { width: w, height: h }
  return { x, y, width, height }
}

function updateNote(id, changes) {
  const notes = loadNotes()
  const idx = notes.findIndex(n => n.id === id)
  if (idx < 0) return
  notes[idx] = { ...notes[idx], ...changes }
  saveNotes(notes)
}

function persistGeometry(id) {
  clearTimeout(geoTimers.get(id))
  geoTimers.set(id, setTimeout(() => {
    geoTimers.delete(id)
    const win = noteWindows.get(id)
    if (!win || win.isDestroyed()) return
    updateNote(id, savedGeometry(id, win))
  }, 300))
}

function nextNotePosition() {
  const notes = loadNotes()
  const { width: sw, height: sh } = screen.getPrimaryDisplay().workAreaSize
  const step = 30
  const maxSteps = Math.floor(Math.min(sw - 480, sh - 500) / step)
  const safe = Math.max(maxSteps, 1)
  const idx = notes.length % safe
  return { x: 100 + idx * step, y: 100 + idx * step }
}

function noteLines(note) {
  return (note.content || '')
    .replace(/<(br|div|li|p)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .split('\n').map(l => l.trim()).filter(Boolean)
}

function isEmptyNote(note) {
  return noteLines(note).length === 0 && !/<img\b/i.test(note.content || '')
}

function noteTitle(note) {
  const title = noteLines(note)[0] || 'Empty note'
  return title.length > 40 ? title.slice(0, 40) + '…' : title
}

// Open a note, or bring it forward if it's already open. Also restores deleted notes.
function openNote(id) {
  const win = noteWindows.get(id)
  if (win && !win.isDestroyed()) { win.show(); win.focus(); return }
  updateNote(id, { closed: false, deletedAt: undefined })
  const note = loadNotes().find(n => n.id === id)
  if (note) createNote(note)
  refreshTray()
}

function refreshTray() {
  if (tray && !tray.isDestroyed()) tray.setContextMenu(buildMenu())
}

function buildMenu() {
  const notes = loadNotes()
  const active = notes.filter(n => !n.deletedAt)
  const deleted = notes.filter(n => n.deletedAt).sort((a, b) => b.deletedAt - a.deletedAt)
  const item = n => ({ label: noteTitle(n), click: () => openNote(n.id) })
  return Menu.buildFromTemplate([
    pendingUpdate
      ? { label: `Update Available — v${pendingUpdate.version}`, click: promptUpdate }
      : { label: 'Check for Updates', click: () => checkForUpdates(false) },
    { type: 'separator' },
    { label: 'New Note', click: spawnNewNote },
    { label: 'Notes', enabled: active.length > 0, submenu: active.map(item) },
    { label: 'Recently Deleted', enabled: deleted.length > 0, submenu: deleted.map(item) },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() },
  ])
}

async function checkForUpdates(silent = true) {
  try {
    const res = await fetch(GITHUB_RELEASES, { headers: { 'User-Agent': 'Notely' } })
    if (!res.ok) return
    const data = await res.json()
    const latest = data.tag_name?.replace(/^v/, '')
    const current = app.getVersion()
    if (!latest || latest === current) {
      if (!silent) dialog.showMessageBox({ type: 'info', title: 'Notely', message: `You're up to date! (v${current})`, buttons: ['OK'] })
      return
    }
    pendingUpdate = { version: latest, url: data.html_url }
    refreshTray()
    if (!silent) promptUpdate()
  } catch {}
}

function promptUpdate() {
  if (!pendingUpdate) return
  dialog.showMessageBox({
    type: 'info',
    title: 'Update Available',
    message: `Notely v${pendingUpdate.version} is available`,
    detail: `You're running v${app.getVersion()}. Download the latest version?`,
    buttons: ['Download', 'Later'],
    defaultId: 0,
  }).then(({ response }) => {
    if (response === 0) shell.openExternal(pendingUpdate.url)
  })
}

function spawnNewNote() {
  const id = String(Date.now())
  const notes = loadNotes()
  const { x, y } = nextNotePosition()
  const note = { id, content: '', color: '#BFD7FF', x, y, width: 380, height: 400 }
  notes.push(note)
  saveNotes(notes)
  createNote(note)
}

function createNote(noteData) {
  const id = noteData.id || String(Date.now())
  const cardW = Math.max(noteData.width ?? 380, 380)
  // Older versions could save a collapsed note's height; fall back to the default
  const cardH = noteData.height >= 200 ? noteData.height : 400

  // Keep the note on whichever display it was left on (nearest one if unplugged)
  const { workArea: area } = screen.getDisplayMatching({
    x: Math.round(noteData.x ?? 100), y: Math.round(noteData.y ?? 100), width: cardW, height: cardH,
  })

  const x = Math.round(Math.max(area.x, Math.min(noteData.x ?? 100, area.x + area.width - cardW)))
  const y = Math.round(Math.max(area.y, Math.min(noteData.y ?? 100, area.y + area.height - cardH)))

  const win = new BrowserWindow({
    x, y,
    width: cardW,
    height: cardH,
    minWidth: 380,
    minHeight: 200,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  })

  win.loadFile('note.html')
  win.webContents.on('did-finish-load', () => {
    win.webContents.send('init-note', { ...noteData, id })
    win.show()
  })

  win.on('moved',   () => persistGeometry(id))
  win.on('resized', () => persistGeometry(id))
  win.on('closed', () => {
    noteWindows.delete(id)
    clearTimeout(geoTimers.get(id))
    geoTimers.delete(id)
    collapsedNotes.delete(id)
    zoomedNotes.delete(id)
    if (isQuitting) return
    // Closing keeps the note (reopen it from the menu bar); blank ones are dropped
    const note = loadNotes().find(n => n.id === id)
    if (note && !note.deletedAt) {
      if (isEmptyNote(note)) saveNotes(loadNotes().filter(n => n.id !== id))
      else updateNote(id, { closed: true })
    }
    flushNotes()
    refreshTray()
  })
  win.on('blur',       () => { if (!win.isDestroyed()) win.webContents.send('window-blur') })
  win.on('focus',      () => { if (!win.isDestroyed()) win.webContents.send('window-focus') })

  noteWindows.set(id, win)
  return id
}

app.whenReady().then(() => {
  app.dock.hide()

  try {
    tray = new Tray(nativeImage.createEmpty())
    tray.setTitle('🗒')
    tray.setToolTip('Notely')
  } catch (e) { console.error('Tray:', e) }

  if (tray) {
    refreshTray()
  }

  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: 'Notely',
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'File',
      submenu: [
        { label: 'New Note', accelerator: 'CmdOrCtrl+N', click: spawnNewNote },
        { type: 'separator' },
        { role: 'close' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'pasteAndMatchStyle' },
        { role: 'selectAll' },
      ],
    },
  ]))

  // Silently check for updates shortly after launch
  setTimeout(() => checkForUpdates(true), 5000)

  const cutoff = Date.now() - TRASH_DAYS * 24 * 60 * 60 * 1000
  const kept = loadNotes().filter(n => !n.deletedAt || n.deletedAt > cutoff)
  if (kept.length !== loadNotes().length) saveNotes(kept)

  const active = kept.filter(n => !n.deletedAt)
  const open = active.filter(n => !n.closed)
  if (active.length === 0) spawnNewNote()
  else if (open.length === 0) openNote(active[active.length - 1].id)
  else open.forEach(n => createNote(n))
  refreshTray()
})

ipcMain.on('save-note', (_e, { id, content, color, font, size }) => {
  const win = noteWindows.get(id)
  const geo = win && !win.isDestroyed() ? savedGeometry(id, win) : {}
  updateNote(id, { ...geo, content, color, font, size })
})

ipcMain.on('open-url', (_e, url) => {
  try {
    const parsed = new URL(url)
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') shell.openExternal(url)
  } catch {}
})

ipcMain.on('delete-note', (_e, { id }) => {
  updateNote(id, { deletedAt: Date.now() })
  flushNotes()
  const win = noteWindows.get(id)
  if (win && !win.isDestroyed()) win.close()
})

ipcMain.on('close-note', (e) => {
  const win = BrowserWindow.fromWebContents(e.sender)
  if (win && !win.isDestroyed()) win.close()
})

ipcMain.on('new-note', spawnNewNote)

ipcMain.on('minimize-note', (e) => {
  const win = BrowserWindow.fromWebContents(e.sender)
  if (!win || win.isDestroyed()) return
  const id = [...noteWindows.entries()].find(([, w]) => w === win)?.[0]
  if (collapsedNotes.has(id)) {
    const { width, height } = collapsedNotes.get(id)
    collapsedNotes.delete(id)
    win.setMinimumSize(380, 200)
    win.setSize(width, height)
    win.setResizable(true)
    setTimeout(() => {
      if (!win.isDestroyed()) win.webContents.send('window-collapsed', false)
    }, 50)
  } else {
    const [width, height] = win.getSize()
    collapsedNotes.set(id, { width, height })
    win.webContents.send('window-collapsed', true)
    setTimeout(() => {
      if (!win.isDestroyed()) {
        win.setResizable(false)
        win.setMinimumSize(380, 36)
        win.setSize(width, 36)
      }
    }, 150)
  }
})

ipcMain.on('zoom-note', (e) => {
  const win = BrowserWindow.fromWebContents(e.sender)
  if (!win || win.isDestroyed()) return
  const id = [...noteWindows.entries()].find(([, w]) => w === win)?.[0]
  if (zoomedNotes.has(id)) {
    zoomedNotes.delete(id)
    win.unmaximize()
    win.webContents.send('window-maximized', false)
  } else {
    zoomedNotes.add(id)
    win.maximize()
    win.webContents.send('window-maximized', true)
  }
})

app.on('before-quit', () => { isQuitting = true; flushNotes() })
app.on('will-quit', flushNotes) // catches edits saved while windows were closing
app.on('window-all-closed', () => { /* keep tray alive */ })
