import { lstatSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export function databasePath(home: string) {
  const file = join(home, 'egri.sqlite')
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (stat && !stat.isFile()) throw Error('数据库必须是普通文件')
  return file
}

export function nativeHome(env: NodeJS.ProcessEnv, base = homedir()) {
  return env.EGRI_NATIVE_HOME ? resolve(env.EGRI_NATIVE_HOME) : join(base, '.egri-native')
}
