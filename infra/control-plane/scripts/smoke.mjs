const token = process.env.CONTROL_PLANE_TOKEN

async function api(path, options = {}) {
  const response = await fetch(`http://127.0.0.1:3100${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...options.headers,
    },
  })
  if (!response.ok) throw new Error(`${options.method || 'GET'} ${path}: ${response.status}`)
  return response.json()
}

const health = await fetch('http://127.0.0.1:3100/health').then((response) => response.json())
if (health.status !== 'ok') throw new Error('Health failed')
const server = await api('/v1/server')
if (!Array.isArray(server.services) || !server.resources?.disk?.total) throw new Error('Server overview failed')
const vaults = await fetch('http://127.0.0.1:3100/v1/vaults', {
  headers: { Authorization: `Bearer ${token}` },
})
if (vaults.status !== 404) throw new Error(`Vault management still exists: ${vaults.status}`)
console.log(JSON.stringify({ health: true, serverServices: server.services.length, vaultManagementRemoved: true }))
