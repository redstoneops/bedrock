import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
const {summarize} = await import(pathToFileURL(process.cwd()+'/events.mjs'));
const rows = [
 ['lo:foo','a','2023-12-31T21:12:04-03:00',14],
 ['lo:foo','a','2023-12-31T20:12:04-03:00',12],
 ['toString','a','2024-02-29T23:16:12Z',-20],
 ['toString','b','2024-03-01T01:16:12+03:00',20],
 ['á','b','2024-03-01T01:16:12+03:00',0],
 ['Z','b','2024-03-01T01:16:12+03:00',1],
 ['Z','c','2024-02-30T00:00:00Z',1],
 ['Z','d','broken',3],
 ['Z','e','2024-02-29T00:00:00Z',3.1],
 ['Z','f','2024-02-29T00:00:00Z',Number.MAX_SAFE_INTEGER+1],
 ['Z','g','2024-02-29T00:00:00Z','5'],
 ['extra','A','2024-02-29T00:05:00+03:00',-1],
].map(([account,id,at,cents])=>Object.freeze({account,id,at,cents}))
const expected=[['lo:foo','2024-01-01',14],['extra','2024-02-28',-1],['Z','2024-02-29',1],['toString','2024-02-29',0],['á','2024-02-29',0]].map(([account,day,cents])=>({account,day,cents}));
assert.deepEqual(summarize(Object.freeze(rows)),expected)
assert.deepEqual(summarize(rows),expected)
assert.deepEqual(summarize([]),[])
console.log("events holdout passed")
