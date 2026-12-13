const {collect} = require(process.cwd() + '/queue.cjs')
const assert = require('node:assert/strict')
const starts = []
const calls = []
const error = Error("same tick")
const run = collect(['c','b','a'],2,key => {
    starts.push(key)
    return new Promise((ok,fail)=>calls.push({ok,fail}))
})
;(async()=>{
 await Promise.resolve()
 assert.deepEqual(starts,['c','b'])
 calls[0].ok(1)
 calls[1].fail(error)
 await assert.rejects(run, e=>e===error)
 await new Promise(resolve=>setImmediate(resolve))
 assert.deepEqual(starts,['c','b'])
 console.log('simultaneous settlement passed')
})()
