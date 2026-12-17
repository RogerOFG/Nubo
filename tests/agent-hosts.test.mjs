import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {KNOWN_AGENTS} from '../src/island/agents.ts';
test('every connectable agent declares its foreground host policy, including terminal-only agents',()=>{
 const hosts=JSON.parse(readFileSync(new URL('../src/core/agent-hosts.json',import.meta.url),'utf8'));
 assert.deepEqual(Object.keys(hosts).sort(),['claude',...Object.keys(KNOWN_AGENTS)].sort());
 for(const names of Object.values(hosts)){assert.ok(Array.isArray(names));for(const name of names)assert.match(name,/^[a-z0-9-]+\.exe$/);}
 assert.ok(hosts['claude-desktop'].includes('claude.exe'));
 for(const agent of ['claude','gemini','copilot','muse','opencode','amp','hermes'])assert.deepEqual(hosts[agent],[]);
});
