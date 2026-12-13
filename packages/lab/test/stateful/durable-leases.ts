export const control = {
	file: "queue.cjs",
	reference: `const fs=require("node:fs");
module.exports=function openQueue(file){
    const load=()=>fs.existsSync(file)?JSON.parse(fs.readFileSync(file,"utf8")):[];
    const save=rows=>fs.writeFileSync(file,JSON.stringify(rows));
    return {
        enqueue(id,priority){
            const rows=load();
            if(rows.some(job=>job.id===id))return false;
            rows.push({id,priority,token:0});
            save(rows);
            return true;
        },
        claim(worker,now,ttl){
            const rows=load();
            const job=rows.filter(x=>!x.done&&(!x.token||x.until<=now)).sort((a,b)=>b.priority-a.priority)[0];
            if(!job)return null;
            job.worker=worker;
            job.token++;
            job.until=now+ttl;
            save(rows);
            return {id:job.id,worker,token:job.token};
        },
        finish(receipt,now){
            const rows=load();
            const job=rows.find(x=>x.id===receipt.id);
            if(!job||job.done||!job.token||job.worker!==receipt.worker||job.token!==receipt.token||job.until<=now)return false;
            job.done=true;
            save(rows);
            return true;
        }
    };
};`,
	mutants: [
		["duplicate ID", "if(rows.some(job=>job.id===id))return false;", ""],
		["completed ID", "job=>job.id===id", "job=>job.id===id&&!job.done"],
		["max priority", "b.priority-a.priority", "a.priority-b.priority"],
		["FIFO on ties", "b.priority-a.priority", "b.priority-a.priority||a.id.localeCompare(b.id)"],
		["lease boundary", "x.until<=now", "x.until<now"],
		["finish boundary", "job.until<=now", "job.until<now"],
		["token fencing", "||job.token!==receipt.token", ""],
		["worker ownership", "||job.worker!==receipt.worker", ""],
		["finish once", "||job.done||", "||"],
		["no reclaim after finish", "!x.done&&", ""],
		[
			"reopen state",
			'const load=()=>fs.existsSync(file)?JSON.parse(fs.readFileSync(file,"utf8")):[];',
			'const snapshot=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,"utf8")):[];const load=()=>snapshot;',
		],
		[
			"persist renewed lease",
			"job.until=now+ttl;\n            save(rows);",
			"job.until=now+ttl;\n            if(job.token===1)save(rows);",
		],
	],
} as const;
