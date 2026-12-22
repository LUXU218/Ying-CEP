import { hasPendingUiField, readConfirmedUiState, readInitialSharedUiState, subscribeConfirmedUiState } from './panel-state'

export const newBackdropAssetId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`

export function createBackdropStore(name: string) {
  function transaction(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest) {
    return new Promise<unknown>((resolve, reject) => {
      const open = indexedDB.open(name, 1)
      open.onupgradeneeded = () => open.result.createObjectStore('media')
      open.onerror = () => reject(open.error)
      open.onsuccess = () => {
        const db = open.result
        try {
          const tx = db.transaction('media', mode)
          tx.onabort = tx.onerror = () => reject(tx.error ?? new Error('壁纸存储事务已取消。'))
          const request = run(tx.objectStore('media'))
          tx.oncomplete = () => resolve(request.result)
        } catch (error) { reject(error) }
        finally { db.close() } // IndexedDB 会等待已创建的事务结束后再关闭连接。
      }
    })
  }
  return {
    put: (id: string, blob: Blob) => transaction('readwrite', store => store.put(blob, id)),
    read(id: string) {
      return transaction('readonly', store => store.get(id)).then(blob => blob instanceof Blob ? blob : null)
    },
    remove: (id: string) => transaction('readwrite', store => store.delete(id)),
  }
}

const watching = new WeakMap<ReturnType<typeof createBackdropStore>, Set<string>>()

// 同一资源在选中和替换时都会登记。等本地草稿和已保存设置都不再引用它时，只删除一次。
export function retireBackdropAsset(store: ReturnType<typeof createBackdropStore>, field: 'appearance' | 'clockPrefs', id: string) {
  const key = `${field}:${id}`
  const ids = watching.get(store) ?? new Set<string>()
  if (!id || ids.has(key)) return
  watching.set(store, ids.add(key))
  const [source, prop] = field === 'appearance' ? ['backdropSource', 'backdropAssetId'] : ['bgSource', 'bgAssetId']
  const references = (prefs: Record<string, unknown> | null) =>
    prefs?.[source] === 'blob' && (prefs[prop] || 'current') === id
  function collect() {
    if (references(readInitialSharedUiState()[field]) || references(readConfirmedUiState()[field]) || hasPendingUiField(field)) return
    stopConfirmed()
    void store.remove(id).catch(console.warn).finally(() => ids.delete(key))
  }
  const stopConfirmed = subscribeConfirmedUiState(collect)
  collect()
}
