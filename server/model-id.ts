import { modelPattern } from '../shared.ts'
import { credential } from './runtime/steps.ts'

// The executing host selects its own model. Never accept a provider from a peer.
export const deviceModelId = process.env.EGRI_DEVICE_MODEL ?? ''
if (deviceModelId && (!validBotModel(deviceModelId) || deviceModelId.length > 116))
  throw Error('Invalid EGRI_DEVICE_MODEL')
const port = Number(process.env.EGRI_GATEWAY_PORT ?? 3425)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid EGRI_GATEWAY_PORT')
export const gatewayURL = 'http://127.0.0.1:' + port + '/v1'

export function validBotModel(id: string) {
  return modelPattern.test(id) && !id.includes('://') && !credential.test(id)
}
