import { test } from 'node:test'
import assert from 'node:assert/strict'
import { expandVars, mergePath, parseRegPath } from '../../src/main/env.ts'

test('Windows PATH parity: parse reg output, expand %VARS%, merge without duplicates', () => {
  const out = '\r\nHKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    %USERPROFILE%\\.cargo\\bin;C:\\Tools\\\r\n\r\n'
  assert.equal(parseRegPath(out), '%USERPROFILE%\\.cargo\\bin;C:\\Tools\\')
  assert.equal(parseRegPath('ERROR: The system was unable to find the specified registry key or value.'), '')
  assert.equal(expandVars('%userprofile%\\x;%NOPE%\\y', { USERPROFILE: 'C:\\Users\\me' }), 'C:\\Users\\me\\x;%NOPE%\\y')
  assert.equal(mergePath(['C:\\a;c:\\TOOLS', 'C:\\Tools\;;C:\\b', 'C:\\a']), 'C:\\a;c:\\TOOLS;C:\\b')
})
