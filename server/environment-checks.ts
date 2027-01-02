import { isIPv4 } from 'node:net'
import { z } from 'zod'
import { environmentPlugin } from './integration-plugins.ts'

// The adapter can narrow or extend the reviewed path catalog. The other
// half of authorization is the target's live HTTP probe declaration.
const paths = environmentPlugin?.groupProbePaths ?? ['/healthz', '/readyz', '/livez', '/health', '/ready']
const resource = z
  .string()
  .max(253)
  .regex(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/)
export const checkInput = z.strictObject({
  query: z.enum(['checks', 'probe']),
  namespace: resource,
  pod: resource,
  container: resource.optional(),
  kind: z.enum(['liveness', 'readiness', 'startup']).optional(),
})
type Check = z.infer<typeof checkInput>
type Run = (command: string) => Promise<string>
export const checkDescription =
  'checks 列出目标 Pod 已声明且获准的 HTTP 健康探针，probe 实际执行这些只读 GET，返回路径、状态码和耗时。两者必填 namespace、pod，可选 container、kind（liveness/readiness/startup），不传则查全部。'

function discovery({ pod, namespace }: Check) {
  // Filter at the source. Never request manifest text, header values,
  // arbitrary paths, host overrides, container arguments or environment.
  const probes = ['liveness', 'readiness', 'startup'].map(
    (kind) =>
      '{{with .' +
      kind +
      'Probe}}{{with .httpGet}}{{if and (not .host) (not .httpHeaders) (eq .scheme "HTTP") (eq .path ' +
      paths.map((p) => JSON.stringify(p)).join(' ') +
      ')}}' +
      'check|{{$name}}|' +
      kind +
      '|{{.port}}|{{.path}}{{"\\n"}}{{end}}{{end}}{{end}}',
  )
  const template = [
    '{{.status.podIP}}|{{.status.hostIP}}|{{if .spec.hostNetwork}}host{{else}}pod{{end}}|{{.status.phase}}{{"\\n"}}',
    '{{range .spec.containers}}{{$name := .name}}',
    '{{range .ports}}{{if .name}}port|{{$name}}|{{.name}}|{{.containerPort}}{{"\\n"}}{{end}}{{end}}',
    ...probes,
    '{{end}}',
  ].join('')
  return (
    'kubectl --request-timeout=10s get pod ' +
    pod +
    ' -n ' +
    namespace +
    " -o go-template='" +
    template +
    "'"
  )
}

function portNumber(raw: string) {
  return /^[1-9][0-9]{0,4}$/.test(raw) && Number(raw) <= 65535 ? Number(raw) : undefined
}

export async function checkPod(input: unknown, run: Run) {
  const check = checkInput.parse(input)
  const [head, ...lines] = (await run(discovery(check))).trim().split(/\r?\n/)
  const [ip, node, network, phase] = head.split('|')
  if (
    !isIPv4(ip) ||
    !isIPv4(node) ||
    ip === node ||
    network !== 'pod' ||
    phase !== 'Running' ||
    !/^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/.test(ip)
  )
    return '未发起 HTTP 请求。需要运行中的独立私网 Pod 地址。'
  const ports = new Map<string, number>()
  const results: string[] = []
  const seen = new Map<string, string>()
  for (const line of lines) {
    const [tag, container, kind, port, path, ...extra] = line.split('|')
    if (!resource.safeParse(container).success || (check.container && container !== check.container))
      continue
    if (tag === 'port' && portNumber(port)) {
      ports.set(container + '|' + kind, Number(port))
      continue
    }
    if (
      tag !== 'check' ||
      extra.length ||
      !checkInput.shape.kind.unwrap().safeParse(kind).success ||
      (check.kind && kind !== check.kind) ||
      !paths.includes(path)
    )
      continue
    const number = portNumber(port) ?? ports.get(container + '|' + port)
    if (!number) continue
    const label = [container, kind, path].join(' ')
    if (check.query === 'checks') {
      results.push(label)
      continue
    }
    const endpoint = ip + ':' + number + path
    let result = seen.get(endpoint)
    if (!result) {
      // No CLI configuration, credentials, proxy, redirects or response bodies.
      // A transport error does not turn a 503 into a failed tool invocation.
      const sample = (
        await run(
          "curl -q --noproxy '*' --proto '=http' --connect-timeout 3 --max-time 8 --silent --output /dev/null --write-out '%{http_code} %{time_total}' 'http://" +
            endpoint +
            "' || true",
        )
      ).trim()
      const match = /^([1-5]\d\d) (\d{1,3}(?:\.\d{1,9})?)$/.exec(sample)
      result = match ? 'HTTP ' + match[1] + ' ' + match[2] + 's' : '未取得 HTTP 状态码'
      seen.set(endpoint, result)
    }
    results.push(label + ' ' + result)
  }
  return results.join('\n') || '未发现匹配且允许测试的 HTTP 探针，未发起请求。请核对目标 Pod 和探针配置。'
}
