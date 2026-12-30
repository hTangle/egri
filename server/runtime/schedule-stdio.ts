// Pass MCP stdio through to this turn's Egri server. No database or CLI settings here.
import { connect } from 'node:net'
const peer = connect(process.argv[2])
peer.once('error', () => {
  process.exitCode = 1
})
peer.once('close', () => process.stdin.destroy())
process.stdout.on('error', () => peer.destroy())
process.stdin.pipe(peer).pipe(process.stdout)
