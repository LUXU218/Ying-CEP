// 存储不可用时保留当前面板的偏好。用户创建的预设走单独的保存流程，失败时需提示。
export function readPreference(key: string): string | null {
  try { return localStorage.getItem(key) }
  catch (error) {
    console.warn('Cannot read panel preference', key, error)
    return null
  }
}

export function readJsonPreference<T>(key: string): T | null {
  const value = readPreference(key)
  if (!value) return null
  try { return JSON.parse(value) as T }
  catch (error) {
    console.warn('Invalid panel preference', key, error)
    return null
  }
}

export function writePreference(key: string, value: string) {
  try { localStorage.setItem(key, value) }
  catch (error) { console.warn('Cannot persist panel preference', key, error) }
}
