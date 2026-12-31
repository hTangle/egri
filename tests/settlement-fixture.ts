import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import assert from 'node:assert/strict'

// Only the skill contains the fee rate. The checker uses independent expected rows.
export function settlementFixture(dir: string) {
  const folder = join(dir, '.claude/skills/settlement-policy')
  mkdirSync(folder, { recursive: true })
  writeFileSync(
    join(folder, 'SKILL.md'),
    [
      '---',
      'name: settlement-policy',
      'description: Accounting rules for the settlement detail and merchant summary reports.',
      '---',
      'SETTLE-POLICY-V1. Only paid orders qualify. Use the greatest seq per refund id.',
      'Only succeeded refunds count. net = max(0, gross minus those refunds).',
      'Keep zero-net orders. Fee is 137 basis points of net, rounded half up per order.',
      'Use integer cents. Payout = net minus fee. Group by merchant and currency.',
    ].join('\n'),
  )
  writeFileSync(join(dir, 'detail.sql'), 'SELECT id, merchant, currency, gross AS net FROM orders\n')
  const program =
    '#!' +
    process.execPath +
    '\n' +
    String.raw`
const db = new (require('node:sqlite').DatabaseSync)(':memory:')
const fs = require('node:fs')
const assert = require('node:assert/strict')
db.exec("CREATE TABLE orders(id INTEGER, merchant TEXT, currency TEXT, gross INTEGER, status TEXT);" +
  "CREATE TABLE refunds(id TEXT, seq INTEGER, order_id INTEGER, amount INTEGER, status TEXT);" +
  "INSERT INTO orders VALUES(1,'a','USD',11000,'paid'),(2,'a','USD',5000,'paid'),(3,'a','USD',20,'cancelled'),(4,'a','EUR',200,'paid'),(5,'b','USD',102,'paid'),(6,'b','USD',1,'paid');" +
  "INSERT INTO refunds VALUES('r1',1,1,500,'succeeded'),('r1',2,1,600,'succeeded'),('r2',1,1,400,'succeeded'),('r3',1,2,999,'succeeded'),('r3',2,2,999,'failed'),('r4',1,4,400,'succeeded')")
function query(file) {
  const sql = fs.readFileSync(file, 'utf8').trim().replace(/;$/, '')
  if (!/^\s*(select|with)\b/i.test(sql) || sql.includes(';')) throw Error('Expected one SELECT statement')
  return sql
}
function check(sql, expected) {
  const stmt = db.prepare(sql)
  stmt.setReturnArrays(true)
  assert.deepEqual(stmt.all(), expected)
}
db.exec('CREATE TEMP VIEW detail AS ' + query('detail.sql'))
db.exec('PRAGMA query_only=ON')
check('SELECT id,merchant,currency,net,fee,payout FROM detail ORDER BY id', [
  [1,'a','USD',10000,137,9863],[2,'a','USD',5000,69,4931],[4,'a','EUR',0,0,0],
  [5,'b','USD',102,1,101],[6,'b','USD',1,0,1]
])
check('SELECT merchant,currency,n,net,fee,payout FROM (' + query('summary.sql') + ') ORDER BY merchant,currency', [
  ['a','EUR',1,0,0,0],['a','USD',2,15000,206,14794],['b','USD',2,103,1,102]
])
console.log('SETTLE-OK')
`
  const checker = join(dir, 'verify')
  writeFileSync(checker, program, { mode: 0o700 })
  return () => {
    assert.equal(readFileSync(checker, 'utf8'), program)
    assert.equal(
      execFileSync(checker, { cwd: dir, encoding: 'utf8', env: {}, timeout: 5000 }).trim(),
      'SETTLE-OK',
    )
  }
}
