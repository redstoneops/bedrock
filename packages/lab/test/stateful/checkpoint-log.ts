export const control = {
	file: "journal.cjs",
	reference: String.raw`const fs=require("node:fs");
function scan(file){
    const data=fs.existsSync(file)?fs.readFileSync(file):Buffer.alloc(0);
    const end=data.lastIndexOf(10)+1;
    const map=new Map();
    const lines=data.subarray(0,end).toString().split("\n");
    for(let i=0;i<lines.length-1;i++){
        try{
            const row=JSON.parse(lines[i]);
            if(typeof row.key!=="string"||!row.key)throw new Error();
            if(row.op==="put"&&Object.hasOwn(row,"value"))map.set(row.key,row.value);
            else if(row.op==="remove")map.delete(row.key);
            else throw new Error();
        }catch{
            throw Object.assign(new Error(),{code:"BAD_RECORD",line:i+1});
        }
    }
    return {map,end};
}
function append(file,row){
    const {end}=scan(file);
    if(fs.existsSync(file))fs.truncateSync(file,end);
    fs.appendFileSync(file,JSON.stringify(row)+"\n");
}
module.exports={
    read:file=>scan(file).map,
    put:(file,key,value)=>append(file,{op:"put",key,value}),
    remove:(file,key)=>append(file,{op:"remove",key})
};`,
	mutants: [
		["missing journal", "fs.existsSync(file)?fs.readFileSync(file):Buffer.alloc(0)", "fs.readFileSync(file)"],
		[
			"multibyte offset",
			"fs.truncateSync(file,end);",
			"fs.truncateSync(file,fs.readFileSync(file).subarray(0,end).toString().length);",
		],
		[
			"read-only recovery",
			"read:file=>scan(file).map",
			"read:file=>{const r=scan(file);if(fs.existsSync(file))fs.truncateSync(file,r.end);return r.map;}",
		],
		["latest value", "map.set(row.key,row.value);", "map.set(row.key,map.has(row.key)?map.get(row.key):row.value);"],
		["remove entry", "map.delete(row.key);", "map.set(row.key,null);"],
		["null value", 'Object.hasOwn(row,"value")', "row.value!=null"],
		["operation validation", "else throw new Error();", "else continue;"],
		[
			"valid torn suffix",
			"return {map,end};",
			"try{const row=JSON.parse(data.subarray(end).toString());map.set(row.key,row.value);}catch{} return {map,end};",
		],
		["line numbers", "line:i+1", "line:i"],
		[
			"ignore empty records",
			"const row=JSON.parse(lines[i]);",
			"if(!lines[i])continue;const row=JSON.parse(lines[i]);",
		],
		[
			"atomic validation",
			"const {end}=scan(file);",
			"const end=fs.existsSync(file)?fs.readFileSync(file).lastIndexOf(10)+1:0;",
		],
		["key type", 'typeof row.key!=="string"||!row.key', "!row.key"],
	],
} as const;
