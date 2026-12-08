import test from 'node:test'
import assert from 'node:assert/strict'
import { assertContainerAction, tokensMatch } from '../src/lib.js'

test('token comparison and protected container actions', () => {
  assert.equal(tokensMatch('same', 'same'), true)
  assert.equal(tokensMatch('wrong', 'same'), false)
  assert.throws(() => assertContainerAction('traefik', 'restart'), /защищён/)
  assert.throws(() => assertContainerAction('obsidian-couchdb', 'stop'), /защищён/)
  assert.throws(() => assertContainerAction('selickiy-landing-migrate-1', 'start'), /защищён/)
  assert.throws(() => assertContainerAction('hello-world', 'delete'), /start/)
  assert.doesNotThrow(() => assertContainerAction('hello-world', 'restart'))
})
