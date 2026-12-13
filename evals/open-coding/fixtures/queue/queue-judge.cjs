const {collect} = require(process.cwd()+'/queue.cjs')
const A=require('node:assert/strict')
const tick=()=>new Promise(res=>setImmediate(res))
const timeout=setTimeout(()=>{console.error("unsettled");process.exit(2)},3000)
;(async()=>{
 for(const n of [0,-3,1.2,NaN,'2'])await A.rejects(async()=>collect([],n,()=>{}),RangeError)
 const called=[], pending=new Map()
 const jobs=Object.freeze(["Z","Z","Y","X","Y","A"])
 const pull=k=>{called.push(k);return new Promise(r=>pending.set(k,r))}
 const result=collect(jobs,2,pull)
 await tick();A.deepEqual(called,['Z','Y']);pending.get('Y')(1)
 await tick();A.deepEqual(called,['Z','Y','X']);pending.get('X')(3)
 await tick();A.deepEqual(called,['Z','Y','X','A']);pending.get('A')(4);pending.get('Z')(9)
 A.deepEqual(await result,[9,9,1,3,1,4])
 A.deepEqual(await collect([],3,pull),[])
 A.deepEqual(await collect(['Z','Y'],2,x=>x),['Z','Y'])
 const err=Error('stop')
 for (const asyncFail of [false,true]){
  const starts=[];let done
  await A.rejects(async()=>collect([1,2,3,4],2,k=>{starts.push(k);if(k===2){if(asyncFail)return Promise.reject(err);throw err}return new Promise(r=>{done=r})}),e=>e===err)
  done(9);await tick();A.deepEqual(starts,[1,2])
 }
 clearTimeout(timeout);console.log('queue holdout passed')
})()
