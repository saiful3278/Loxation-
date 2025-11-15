import React, { useEffect, useRef, useState } from 'react'
import L from 'leaflet'
import { createClient } from '@supabase/supabase-js'

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL
const supabaseAnon = import.meta.env.VITE_SUPABASE_ANON_KEY
const supabase = createClient(supabaseUrl, supabaseAnon)
const MAX_POINTS = 500
const ACTIVE_WINDOW_MS = 20000
const formatAgo = (iso, nowTs) => {
  if (!iso) return ''
  const t = new Date(iso).getTime()
  const diff = Math.max(0, nowTs - t)
  const s = Math.floor(diff / 1000)
  if (s < 60) return `${s}s ago`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ago`
  const d = Math.floor(h / 24)
  return `${d}d ago`
}
const parseDevice = (id) => {
  if (!id) return { device: '', suffix: null }
  const parts = String(id).split('-')
  const last = parts[parts.length - 1]
  if (['1','2','3'].includes(last)) {
    return { device: parts.slice(0, -1).join('-'), suffix: last }
  }
  return { device: id, suffix: null }
}

export default function App() {
  const mapRef = useRef(null)
  const markerRef = useRef(null)
  const pathRef = useRef(null)
  const [status, setStatus] = useState('disconnected')
  const [users, setUsers] = useState([])
  const initialSelected = (() => {
    const qp = new URLSearchParams(window.location.search)
    return qp.get('user')
  })()
  const [selected, setSelected] = useState(initialSelected)
  const [now, setNow] = useState(Date.now())
  const userChannelRef = useRef(null)
  const [lastTs, setLastTs] = useState(null)
  const [currentPoint, setCurrentPoint] = useState(null)
  const [autoFit, setAutoFit] = useState(true)
  const [filterText, setFilterText] = useState('')
  const [notes, setNotes] = useState([])
  const [newNote, setNewNote] = useState('')
  const [notesCollapsed, setNotesCollapsed] = useState(true)
  const [locationsCollapsed, setLocationsCollapsed] = useState(true)

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])

  useEffect(() => {
    supabase
      .from('locations')
      .select('user_id, lat, lng, accuracy, updated_at')
      .order('updated_at', { ascending: false })
      .limit(200)
      .then(({ data }) => {
        if (!data) return
        const map = new Map()
        for (const row of data) {
          if (!map.has(row.user_id)) map.set(row.user_id, row)
        }
        setUsers(Array.from(map.values()))
      })

    // Fetch existing notes
    supabase
      .from('notes')
      .select('*')
      .order('created_at', { ascending: false })
      .then(({ data }) => {
        if (data) setNotes(data)
      })

    const listChannel = supabase.channel('public:locations:list')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'locations' }, (p) => {
        const row = p.new ?? p.old
        if (!row?.user_id) return
        const lat = row.lat != null ? parseFloat(row.lat) : null
        const lng = row.lng != null ? parseFloat(row.lng) : null
        setUsers((prev) => {
          const idx = prev.findIndex((u) => u.user_id === row.user_id)
          const next = [...prev]
          if (idx >= 0) next[idx] = { user_id: row.user_id, lat, lng, accuracy: row.accuracy, updated_at: row.updated_at }
          else next.unshift({ user_id: row.user_id, lat, lng, accuracy: row.accuracy, updated_at: row.updated_at })
          return next
        })
      })
      .subscribe((s) => setStatus(s === 'SUBSCRIBED' ? 'connected' : 'disconnected'))

    // Subscribe to notes realtime
    const notesChannel = supabase.channel('public:notes')
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'notes' }, (payload) => {
        setNotes((prev) => [payload.new, ...prev])
      })
      .subscribe()

    return () => {
      listChannel.unsubscribe()
      notesChannel.unsubscribe()
      if (userChannelRef.current) userChannelRef.current.unsubscribe()
      if (mapRef.current) mapRef.current.remove()
    }
  }, [])

  useEffect(() => {
    if (!selected) {
      if (userChannelRef.current) {
        userChannelRef.current.unsubscribe()
        userChannelRef.current = null
      }
      if (mapRef.current) {
        try { mapRef.current.remove() } catch {}
        mapRef.current = null
        markerRef.current = null
        pathRef.current = null
      }
      setCurrentPoint(null)
      setLastTs(null)
      return
    }
    const container = document.getElementById('map')
    if (container && container._leaflet_id) {
      try { mapRef.current?.remove() } catch {}
      delete container._leaflet_id
    }
    const map = L.map('map').setView([0, 0], 12)
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { attribution: '© OSM' }).addTo(map)
    const marker = L.marker([0, 0]).addTo(map)
    mapRef.current = map
    markerRef.current = marker

    const ch = supabase.channel(`public:locations:user:${selected}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'locations' }, (p) => {
        const row = p.new ?? p.old
        if (!row || row.user_id !== selected) return
        const lat = row.lat != null ? parseFloat(row.lat) : null
        const lng = row.lng != null ? parseFloat(row.lng) : null
        if (lat != null && lng != null) {
          setLastTs(row.updated_at)
          setCurrentPoint({ lat, lng, accuracy: row.accuracy, updated_at: row.updated_at })
          marker.setLatLng([lat, lng])
          if (!pathRef.current) {
            const poly = L.polyline([[lat, lng]], { color: '#90CAF9', weight: 3, opacity: 0.5 })
            poly.addTo(map)
            pathRef.current = poly
          } else {
            pathRef.current.addLatLng([lat, lng])
            const latlngs = pathRef.current.getLatLngs()
            if (latlngs.length > MAX_POINTS) {
              pathRef.current.setLatLngs(latlngs.slice(latlngs.length - MAX_POINTS))
            }
          }
          const latlngsNow = pathRef.current ? pathRef.current.getLatLngs() : []
          if (autoFit) {
            if (latlngsNow.length >= 2) {
              map.fitBounds(pathRef.current.getBounds(), { padding: [20, 20], maxZoom: 17 })
            } else {
              map.setView([lat, lng], 15)
            }
          }
        }
      })
      .subscribe()
    userChannelRef.current = ch

    const initial = users.find((u) => u.user_id === selected)
    if (initial?.lat != null && initial?.lng != null) {
      const lat = parseFloat(initial.lat)
      const lng = parseFloat(initial.lng)
      marker.setLatLng([lat, lng])
      map.setView([lat, lng], 15)
    }

    supabase
      .from('locations')
      .select('lat,lng,accuracy,updated_at')
      .eq('user_id', selected)
      .order('updated_at', { ascending: true })
      .limit(MAX_POINTS)
      .then(({ data }) => {
        if (!data) return
        const pts = []
        for (const r of data) {
          const lt = r.lat != null ? parseFloat(r.lat) : null
          const lg = r.lng != null ? parseFloat(r.lng) : null
          if (lt != null && lg != null) pts.push([lt, lg])
        }
        if (pts.length >= 1) {
          const poly = L.polyline(pts, { color: '#90CAF9', weight: 3, opacity: 0.5 })
          poly.addTo(map)
          pathRef.current = poly
          const last = pts[pts.length - 1]
          marker.setLatLng(last)
          const lastRow = data[data.length - 1]
          setLastTs(lastRow?.updated_at ?? null)
          setCurrentPoint(lastRow ? { lat: parseFloat(lastRow.lat), lng: parseFloat(lastRow.lng), accuracy: lastRow.accuracy, updated_at: lastRow.updated_at } : null)
          if (pts.length >= 2) {
            map.fitBounds(poly.getBounds(), { padding: [20, 20], maxZoom: 17 })
          } else {
            map.setView(last, 15)
          }
        }
      })

    return () => {
      ch.unsubscribe()
      if (pathRef.current) {
        map.removeLayer(pathRef.current)
        pathRef.current = null
      }
      map.remove()
    }
  }, [selected])

  const handleAddNote = async (e) => {
    e.preventDefault()
    if (!newNote.trim()) return
    
    const { error } = await supabase
      .from('notes')
      .insert([{ content: newNote.trim() }])
    
    if (!error) {
      setNewNote('')
    }
  }

  return (
    <>
      <div className="appBar"><div className="appTitle">Locations</div></div>
      <div className={`container ${!selected ? 'no-selection' : ''}`}>
      {!selected && (
        <div className={`sidebar ${!notesCollapsed ? 'notes-open' : ''} ${!locationsCollapsed ? 'users-open' : ''}`}>
          <div className={`usersSection ${locationsCollapsed ? 'collapsed' : ''}`}>
            <div className="sidebarHeader" onClick={() => setLocationsCollapsed(!locationsCollapsed)} style={{ cursor: 'pointer', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div style={{ width: '100%' }}>
                <div className="title">Users <span className="badge">{users.length}</span></div>
                {!locationsCollapsed && <input className="search" placeholder="Search user_id" value={filterText} onChange={(e) => setFilterText(e.target.value)} onClick={(e) => e.stopPropagation()} />}
              </div>
              <span className={`collapseIcon ${locationsCollapsed ? 'collapsed' : ''}`}>▼</span>
            </div>
            {!locationsCollapsed && (
              <div className="usersList">
          {users.filter((u) => (filterText ? u.user_id.toLowerCase().includes(filterText.toLowerCase()) : true)).map((u) => {
            const active = u.updated_at ? (Date.now() - new Date(u.updated_at).getTime() <= ACTIVE_WINDOW_MS) : false
            const { device, suffix } = parseDevice(u.user_id)
            return (
              <button className="userItem" key={u.user_id} onClick={() => { setSelected(u.user_id); const url = new URL(window.location.href); url.searchParams.set('user', u.user_id); window.history.replaceState({}, '', url) }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span className={active ? 'dot active' : 'dot inactive'}></span>
                  <span>{device}</span>
                  {suffix && <span className="chip">{suffix}</span>}
                </div>
                <div className="userTime">{u.updated_at ? formatAgo(u.updated_at, now) : ''}</div>
              </button>
            )
          })}
              </div>
            )}
          </div>
          
          <div className={`notesSection ${notesCollapsed ? 'collapsed' : ''}`}>
            <div className="notesHeader" onClick={() => setNotesCollapsed(!notesCollapsed)} style={{ cursor: 'pointer', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span>Notes {notesCollapsed && `(${notes.length})`}</span>
              <span className={`collapseIcon ${notesCollapsed ? 'collapsed' : ''}`}>▼</span>
            </div>
            {!notesCollapsed && (
              <>
                <form onSubmit={handleAddNote} className="noteForm">
                  <textarea
                    className="noteInput"
                    placeholder="Add a note..."
                    value={newNote}
                    onChange={(e) => setNewNote(e.target.value)}
                    rows="2"
                  />
                  <button type="submit" className="noteSubmit">Add Note</button>
                </form>
                <div className="notesList">
                  {notes.map((note) => (
                    <div key={note.id} className="noteItem">
                      <div className="noteContent">{note.content}</div>
                      <div className="noteTime">{formatAgo(note.created_at, now)}</div>
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>
      )}
      {selected && (
        <div className="mapWrap">
          <div className="topBar">
            <button className="backBtn" onClick={() => { setSelected(null); const url = new URL(window.location.href); url.searchParams.delete('user'); window.history.replaceState({}, '', url) }}>Back</button>
            <div className="status" style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
                <span>Realtime: {status}</span>
                <span className={(lastTs && (Date.now() - new Date(lastTs).getTime() <= ACTIVE_WINDOW_MS)) ? 'dot active' : 'dot inactive'}></span>
                <span>{lastTs ? `Last: ${formatAgo(lastTs, now)}` : 'No updates'}</span>
                {selected && (() => { const { device, suffix } = parseDevice(selected); return (
                  <span style={{ display:'flex', alignItems:'center', gap:8 }}>
                    <span>Device: {device}</span>
                    {suffix && <span className="chip">{suffix}</span>}
                  </span>
                ) })()}
                <button className="chip" onClick={() => setAutoFit((v) => !v)}>{autoFit ? 'Auto-fit: ON' : 'Auto-fit: OFF'}</button>
                <button className="chip" onClick={() => { if (pathRef.current && mapRef.current) { mapRef.current.removeLayer(pathRef.current); pathRef.current = null } }}>{'Clear trail'}</button>
              </div>
            </div>
          {currentPoint && (
            <div className="infoBar">
              <div>Lat: {currentPoint.lat?.toFixed(6)} Lng: {currentPoint.lng?.toFixed(6)}</div>
              <div>Accuracy: {currentPoint.accuracy ?? ''}m</div>
              <div>Points: {pathRef.current ? pathRef.current.getLatLngs().length : 0}</div>
            </div>
          )}
          <div id="map" className="map"></div>
        </div>
      )}
    </div>
    </>
  )
}
