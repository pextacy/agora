// Builds devvit.json = scripts/devvit.core.json + every src/server/features/*.devvit.json fragment.
// Fragment shape (all optional): {"menu": {"items": []}, "forms": {}, "scheduler": {"tasks": {}},
// "settings": {"subreddit": {}, "global": {}}, "permissions": {"realtime": true, ...}}
import {readdirSync, readFileSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'

const core = JSON.parse(readFileSync('scripts/devvit.core.json', 'utf8'))
const dir = 'src/server/features'
const frags = readdirSync(dir)
  .filter(f => f.endsWith('.devvit.json'))
  .sort()
const out = structuredClone(core)
for (const f of frags) {
  const frag = JSON.parse(readFileSync(join(dir, f), 'utf8'))
  if (frag.menu?.items) out.menu.items.push(...frag.menu.items)
  for (const [k, v] of Object.entries(frag.forms ?? {})) {
    if (out.forms[k]) throw Error(`${f}: duplicate form ${k}`)
    out.forms[k] = v
  }
  for (const [k, v] of Object.entries(frag.scheduler?.tasks ?? {})) {
    if (out.scheduler.tasks[k]) throw Error(`${f}: duplicate task ${k}`)
    out.scheduler.tasks[k] = v
  }
  for (const scope of ['subreddit', 'global']) {
    for (const [k, v] of Object.entries(frag.settings?.[scope] ?? {})) {
      out.settings ??= {}
      out.settings[scope] ??= {}
      if (out.settings[scope][k]) throw Error(`${f}: duplicate setting ${k}`)
      out.settings[scope][k] = v
    }
  }
  for (const [k, v] of Object.entries(frag.permissions ?? {})) {
    if (typeof v === 'boolean')
      out.permissions[k] = out.permissions[k] === true || v
    else out.permissions[k] = v
  }
}
writeFileSync('devvit.json', `${JSON.stringify(out, null, 2)}\n`)
console.log(`devvit.json: merged ${frags.length} fragment(s)`)
