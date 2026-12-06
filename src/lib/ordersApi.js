import { isConfigured, supabase } from './backendConfig'

const LOCAL_KEY = 'orders'
const readLocal = () => { try { return JSON.parse(localStorage.getItem(LOCAL_KEY) || '[]') } catch { return [] } }
const writeLocal = (orders) => localStorage.setItem(LOCAL_KEY, JSON.stringify(orders))

// Wipes orders cached in THIS browser only (does not touch Supabase).
export function clearLocalOrders() { localStorage.removeItem(LOCAL_KEY) }

// Payment screenshots go to Storage (random file name) instead of bloating the database.
async function uploadProof(dataUri) {
  const blob = await (await fetch(dataUri)).blob()
  const path = `${crypto.randomUUID()}.${blob.type.includes('png') ? 'png' : 'jpg'}`
  const { error } = await supabase.storage.from('payment-proofs').upload(path, blob, { contentType: blob.type })
  if (error) throw error
  return supabase.storage.from('payment-proofs').getPublicUrl(path).data.publicUrl
}

// Marks/unmarks an order in this browser as "not yet in Supabase" so it can be retried later.
const setUnsynced = (id, flag) => writeLocal(readLocal().map((o) => (String(o.id) === String(id) ? { ...o, _unsynced: flag } : o)))

async function pushOrder(order) {
  let data = { ...order }
  delete data._unsynced
  if (String(order.paymentProof || '').startsWith('data:')) {
    try { data = { ...data, paymentProof: await uploadProof(order.paymentProof) } } catch (e) { console.warn('[ordersApi] proof upload failed, keeping inline', e) }
  }
  // created_at must be a real ISO timestamp. order.createdAt is a locale string
  // (e.g. "06/12/2026, 13:55:10") which Postgres rejects, so the insert used to fail silently.
  const { error } = await supabase.from('orders').insert({ id: String(order.id), status: order.status || 'Pending', created_at: new Date(Number(order.id) || Date.now()).toISOString(), data })
  if (error && error.code !== '23505') throw error // 23505 = already saved, fine
}

// Saves locally first (customer's success page works instantly), then to Supabase.
export async function saveOrder(order) {
  writeLocal([...readLocal(), { ...order, _unsynced: true }])
  if (!isConfigured()) return { synced: false, reason: 'not_configured' }
  // Weak mobile networks are the usual reason an order is "skipped", so try up to 3 times before giving up.
  let lastErr
  for (const wait of [0, 1500, 4000]) {
    if (wait) await new Promise((r) => setTimeout(r, wait))
    try {
      await pushOrder(order)
      setUnsynced(order.id, false)
      return { synced: true }
    } catch (err) { lastErr = err; console.warn('[ordersApi] saveOrder attempt failed:', err) }
  }
  console.error('[ordersApi] saveOrder failed:', lastErr)
  return { synced: false, reason: 'error', error: lastErr }
}

// Re-sends any order that was saved on this device but never reached Supabase.
let retrying = false
export async function retryUnsyncedOrders() {
  if (retrying || !isConfigured()) return
  const todo = readLocal().filter((o) => o._unsynced)
  if (!todo.length) return
  retrying = true
  for (const o of todo) {
    try { await pushOrder(o); setUnsynced(o.id, false) } catch (e) { console.warn('[ordersApi] retry failed', e); break }
  }
  retrying = false
}
if (typeof window !== 'undefined') {
  setTimeout(retryUnsyncedOrders, 3000)
  window.addEventListener('online', retryUnsyncedOrders)
}

const byNewest = (a, b) => Number(b.id) - Number(a.id)
const notBf = (o) => o.source !== 'blackfriday' // Black Friday orders belong to the BF admin

export async function fetchOrders() {
  const local = readLocal()
  if (!isConfigured()) return { orders: local.filter(notBf).sort(byNewest), source: 'local', reason: 'not_configured' }
  try {
    const { data, error } = await supabase.from('orders').select('*').range(0, 4999)
    if (error) throw error
    const remote = data.map((r) => ({ ...r.data, id: r.id, status: r.status }))
    const ids = new Set(remote.map((o) => String(o.id)))
    const merged = [...remote, ...local.filter((o) => !ids.has(String(o.id)))].filter(notBf).sort(byNewest)
    return { orders: merged, source: 'cloud' }
  } catch (err) {
    console.error('[ordersApi] fetchOrders failed:', err)
    return { orders: local.filter(notBf).sort(byNewest), source: 'local', reason: 'error', error: err }
  }
}

export async function updateOrderStatus(id, status) {
  writeLocal(readLocal().map((o) => (String(o.id) === String(id) ? { ...o, status } : o)))
  if (!isConfigured()) return { synced: false, reason: 'not_configured' }
  try {
    const { error } = await supabase.from('orders').update({ status }).eq('id', String(id))
    if (error) throw error
    return { synced: true }
  } catch (err) {
    console.error('[ordersApi] updateOrderStatus failed:', err)
    return { synced: false, reason: 'error', error: err }
  }
}

// Live: calls `cb` whenever any order is added or changed. Returns an unsubscribe function.
export function subscribeOrders(cb) {
  if (!supabase) return () => {}
  const ch = supabase.channel('orders-live').on('postgres_changes', { event: '*', schema: 'public', table: 'orders' }, () => cb()).subscribe()
  return () => { supabase.removeChannel(ch) }
}