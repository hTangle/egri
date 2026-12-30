export const skill = 'example-environment'
export const label = 'sample-site'
export const script = 'lookup.sh'
export const allowNative = true
export async function resolveTarget(id, signal, request) {
  if (request === globalThis.fetch) throw Error('Tests never connect to a real service')
  const response = await request('https://registry.example.invalid/', {
    signal,
    method: 'POST',
    body: JSON.stringify({ env_id: id }),
  })
  if (!response.ok) throw Error('lookup failed')
  return response.json()
}
