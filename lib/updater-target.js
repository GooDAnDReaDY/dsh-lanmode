import { homedir } from 'node:os'
import { basename, resolve } from 'node:path'

function validProfileName(value) {
  return (
    typeof value === 'string' &&
    value !== '' &&
    value !== '.' &&
    value !== '..' &&
    !value.includes('/') &&
    !value.includes('\\') &&
    !/[\0-\x1f\x7f]/.test(value)
  )
}
function profileNameFromArgv(argv) {
  for (let index = 2; index < argv.length; index += 1) {
    if (argv[index] === '--profile') return argv[index + 1]
    if (argv[index]?.startsWith('--profile=')) return argv[index].slice('--profile='.length)
  }
  return argv[2] === 'web' ? 'web' : undefined
}
export function resolveProfileTarget({ env = process.env, argv = process.argv, home = homedir() } = {}) {
  const rawDir = typeof env.DSH_PROFILE_DIR === 'string' ? env.DSH_PROFILE_DIR.trim() : ''
  const selected = profileNameFromArgv(argv)
  const requested = validProfileName(selected) ? selected : undefined
  if (rawDir) {
    const profileDir = resolve(rawDir)
    const dirName = basename(profileDir)
    const conflict = requested !== undefined && requested !== dirName
    return { profileName: requested ?? (validProfileName(dirName) ? dirName : 'web'), profileDir, conflict }
  }
  const rawHome = typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
  const dshHome = rawHome ? resolve(rawHome) : resolve(home, '.dsh')
  const profileName = requested ?? 'web'
  return { profileName, profileDir: resolve(dshHome, 'profiles', profileName), conflict: false }
}
