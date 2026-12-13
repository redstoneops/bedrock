export const control = {
	file: "cache.cjs",
	reference: `module.exports=function createCache(load,now,ttl){
    const entries=new Map();
    return {
        get(key){
            const old=entries.get(key);
            if(old&&now()<old.until)return old.promise;
            const entry={until:Infinity};
            let value;
            try{value=load(key);}catch(error){return Promise.reject(error);}
            entry.promise=Promise.resolve(value).then(
                result=>{
                    entry.until=now()+ttl;
                    return result;
                },
                error=>{
                    if(entries.get(key)===entry)entries.delete(key);
                    throw error;
                }
            );
            entries.set(key,entry);
            return entry.promise;
        },
        invalidate(key){entries.delete(key);}
    };
};`,
	mutants: [
		["load time vs completion", "const entry={until:Infinity};", "const entry={until:now()+ttl};"],
		["expiry boundary", "now()<old.until", "now()<=old.until"],
		["late success", "entry.until=now()+ttl;", "entry.until=now()+ttl;entries.set(key,entry);"],
		["late rejection", "if(entries.get(key)===entry)entries.delete(key);", "entries.delete(key);"],
		["failed load retry", "if(entries.get(key)===entry)entries.delete(key);", "entry.until=now()+ttl;"],
		["sync failures", "return Promise.reject(error);", "throw error;"],
		["falsey values", "entry.until=now()+ttl;", "entry.until=result?now()+ttl:now();"],
		["key isolation", "invalidate(key){entries.delete(key);}", "invalidate(key){entries.clear();}"],
		[
			"pending invalidation",
			"invalidate(key){entries.delete(key);}",
			"invalidate(key){if(entries.get(key)?.until!==Infinity)entries.delete(key);}",
		],
		["pending result", "return result;", "return new Promise(resolve=>{if(result!==null)resolve(result);});"],
	],
} as const;
